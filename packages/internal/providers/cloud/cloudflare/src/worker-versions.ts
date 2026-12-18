import { createHash } from "node:crypto";
import {
	type HttpTransport,
	type ResourceMutationJournal,
	stableDigest,
} from "@hobo/core";
import type { JsonObject, JsonValue } from "@hobo/core/json";
import {
	isJsonArray,
	isJsonNumber,
	isJsonObject,
	isJsonString,
} from "@hobo/core/json-value";
import { parseSecretRef } from "@hobo/secrets-locators";
import {
	checkWorkerAllocationObservation,
	checkWorkerAllocationStep,
	checkWorkerVersionId,
	checkWorkerVersionRef,
	checkWorkerVersionUpload,
} from "./_generated/cue/data_models/parse.js";
import type {
	WorkerAllocationStep,
	WorkerVersionRef,
	WorkerVersionUpload,
} from "./_generated/cue/data_models/types.js";
import {
	type CloudflareResolverOptions,
	parseCloudflareEnvelope,
	sendCloudflareRequest,
	WORKER_MULTIPART_BOUNDARY,
	workerModuleMultipart,
} from "./resolvers.js";
import { guardedCloudflareTransport } from "./transport.js";

type Action = "adopt" | "upload" | "inspect" | "shift" | "restore";
export interface CloudflareWorkerVersionOptions
	extends CloudflareResolverOptions {
	readonly mutationJournal: ResourceMutationJournal;
	readonly verifyWorkerControl: (input: {
		readonly action: Action;
		readonly accountId: string;
		readonly scriptName: string;
		readonly desired: JsonObject;
	}) => Promise<boolean>;
}
type Reason =
	| "APPROVAL_REQUIRED"
	| "WRONG_TARGET"
	| "INTEGRITY_MISMATCH"
	| "STALE_PLAN"
	| "CONFLICT"
	| "RECOVERY_UNAVAILABLE"
	| "UNKNOWN_OUTCOME"
	| "INSUFFICIENT_EVIDENCE"
	| "INCOMPATIBLE_BINDINGS"
	| "INVALID_ALLOCATION";
export class CloudflareWorkerVersionError extends Error {
	constructor(
		readonly code: Reason,
		message: string,
	) {
		super(message);
		this.name = "CloudflareWorkerVersionError";
	}
}
function fail(code: Reason, message: string): never {
	throw new CloudflareWorkerVersionError(code, message);
}
function incomplete(): never {
	return fail(
		"INSUFFICIENT_EVIDENCE",
		"Cloudflare did not supply complete Worker version or deployment evidence.",
	);
}
function drift(): never {
	return fail(
		"STALE_PLAN",
		"The active Worker deployment changed. Inspect the allocation and approve a fresh step.",
	);
}
function incompatible(): never {
	return fail(
		"INCOMPATIBLE_BINDINGS",
		"Worker bindings or Durable Object migrations differ. Use compatible versions.",
	);
}
function conflict(): never {
	return fail(
		"CONFLICT",
		"A different operation owns this deployment or operation ID. Reconcile the existing step first.",
	);
}
function wrong(): never {
	return fail(
		"WRONG_TARGET",
		"Pin immutable versions of the same Worker script in the approved account.",
	);
}
function requestId(ref: WorkerVersionRef, operationId: string) {
	return JSON.stringify([
		"cloudflare.worker",
		ref.accountId,
		ref.scriptName,
		operationId,
	]);
}
function versionId(raw: JsonValue | undefined) {
	const id = checkWorkerVersionId(raw);
	if (!id.ok) incomplete();
	return id.value;
}
function refPayload(ref: WorkerVersionRef) {
	return { ...ref };
}
function compatibleResources(record: JsonObject, ref: WorkerVersionRef) {
	const resources = record.resources;
	if (
		record.id !== ref.versionId ||
		!isJsonObject(resources) ||
		!isJsonObject(resources.script) ||
		!isJsonObject(resources.script_runtime) ||
		!isJsonArray(resources.bindings)
	)
		incomplete();
	if (resources.script.etag !== ref.etag)
		fail(
			"INTEGRITY_MISMATCH",
			"The version content identifier differs from the approved receipt.",
		);
	const names = new Set<string>();
	const bindings = resources.bindings
		.map((row) => {
			if (
				!isJsonObject(row) ||
				!isJsonString(row.name) ||
				!row.name ||
				names.has(row.name) ||
				!isJsonString(row.type)
			)
				incomplete();
			names.add(row.name);
			return { ...row, name: row.name, type: row.type };
		})
		.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	if (stableDigest(bindings) !== ref.bindingsDigest) incompatible();
	const runtime = resources.script_runtime;
	const tag = runtime.migration_tag;
	if (tag !== undefined && tag !== null && !isJsonString(tag)) incomplete();
	const handlers = resources.script.named_handlers ?? [];
	const declarations = runtime.exports === undefined ? {} : runtime.exports;
	if (!isJsonArray(handlers) || !isJsonObject(declarations)) incomplete();
	for (const declaration of Object.values(declarations)) {
		if (
			!isJsonObject(declaration) ||
			(declaration.type !== "worker" &&
				declaration.type !== "durable-object") ||
			(declaration.state !== undefined && declaration.state !== "created")
		)
			incompatible();
	}
	return {
		bindings,
		runtime,
		classes: stableDigest([tag ?? null, handlers, declarations]),
	};
}

function weights(
	deployment: JsonObject,
	previous: WorkerVersionRef,
	candidate?: WorkerVersionRef,
) {
	if (
		deployment.strategy !== "percentage" ||
		!isJsonArray(deployment.versions) ||
		deployment.versions.length < 1 ||
		deployment.versions.length > 2
	)
		drift();
	const allocation = new Map<string, number>();
	for (const row of deployment.versions) {
		if (
			!isJsonObject(row) ||
			!isJsonString(row.version_id) ||
			!isJsonNumber(row.percentage) ||
			!Number.isInteger(row.percentage) ||
			row.percentage <= 0 ||
			row.percentage > 100 ||
			allocation.has(row.version_id) ||
			(row.version_id !== previous.versionId &&
				row.version_id !== candidate?.versionId)
		)
			drift();
		allocation.set(row.version_id, row.percentage);
	}
	const previousPercent = allocation.get(previous.versionId) ?? 0;
	const candidatePercent = candidate
		? (allocation.get(candidate.versionId) ?? 0)
		: 0;
	if (previousPercent + candidatePercent !== 100) drift();
	return {
		deploymentId: versionId(deployment.id),
		previousPercent,
		candidatePercent,
	};
}

export function cloudflareWorkerVersionCapabilities() {
	return (["adopt", "inspect", "shift", "restore", "upload"] as const).map(
		(operation) =>
			({
				operation,
				type: "worker",
				subject: operation === "upload" ? "content" : "revision",
				mediaType:
					operation === "upload"
						? "application/javascript+module"
						: "application/vnd.cloudflare.worker.version+json",
				os: "portable",
				arch: "universal",
				runtime: "cloudflare-workers",
				approvalScope: "release.production",
				unit: "requests",
				percentages: operation === "shift" ? [5, 25, 100] : [100],
				assurance:
					operation === "upload" ? "identical-bytes" : "provider-revision",
				recovery: "restore",
			}) as const,
	);
}

export function createCloudflareWorkerVersionAdapter(
	options: CloudflareWorkerVersionOptions,
	transport: HttpTransport,
	credentialRef: string,
) {
	const guarded = guardedCloudflareTransport(transport);
	const journal = options.mutationJournal;
	async function authorize(
		ref: WorkerVersionRef,
		action: Action,
		desired: JsonObject,
	) {
		if (ref.accountId !== options.accountId) wrong();
		if (
			!(await options
				.verifyWorkerControl({
					action,
					accountId: ref.accountId,
					scriptName: ref.scriptName,
					desired,
				})
				.catch(() => false))
		)
			fail(
				"APPROVAL_REQUIRED",
				"Verify the exact Worker, version receipts and requested action with the account owner.",
			);
		let token: string;
		try {
			const locator = /^owner:\/\/[A-Za-z_][A-Za-z0-9_.-]{0,127}$/u.test(
				credentialRef,
			)
				? credentialRef
				: parseSecretRef(credentialRef).ref;
			token = await options.resolveCredential(locator);
			if (!token.trim() || /[\r\n]/.test(token)) incomplete();
		} catch {
			fail(
				"APPROVAL_REQUIRED",
				"A scoped owner credential locator is required.",
			);
		}
		return async (suffix: string, body?: string, multipart = false) => {
			try {
				const response = await sendCloudflareRequest(guarded, token, {
					path: `/accounts/${ref.accountId}/workers/scripts/${ref.scriptName}/${suffix}`,
					method: body === undefined ? "GET" : "POST",
					...(body === undefined ? undefined : { rawBody: body }),
					...(multipart
						? {
								contentType: `multipart/form-data; boundary=${WORKER_MULTIPART_BOUNDARY}`,
							}
						: undefined),
				});
				if (!body && response.status === 404) return undefined;
				if (response.status < 200 || response.status > 299) incomplete();
				const result = parseCloudflareEnvelope(
					response,
					"Worker version",
				).result;
				if (!isJsonObject(result)) incomplete();
				return result;
			} catch {
				if (body !== undefined)
					fail(
						"UNKNOWN_OUTCOME",
						"Inspect the Worker version or deployment before trying another operation.",
					);
				return incomplete();
			}
		};
	}
	type Request = Awaited<ReturnType<typeof authorize>>;
	async function readVersion(
		request: Request,
		ref: WorkerVersionRef,
		recovery = false,
	) {
		const record = await request(`versions/${ref.versionId}`);
		if (!record)
			fail(
				recovery ? "RECOVERY_UNAVAILABLE" : "WRONG_TARGET",
				"The pinned Worker version is unavailable. Choose an existing compatible version.",
			);
		return compatibleResources(record, ref);
	}
	async function current(request: Request) {
		const result = await request("deployments");
		if (
			!result ||
			!isJsonArray(result.deployments) ||
			!result.deployments.length
		)
			incomplete();
		let found: JsonObject | undefined;
		let newest = -1;
		for (const row of result.deployments) {
			if (!isJsonObject(row) || !isJsonString(row.created_on)) incomplete();
			const time = Date.parse(row.created_on);
			if (!Number.isFinite(time) || time === newest) incomplete();
			if (time > newest) {
				found = row;
				newest = time;
			}
		}
		if (!found) incomplete();
		return found;
	}
	async function claim(mutationId: string, requestDigest: string) {
		if (journal?.persistence !== "durable-cas")
			fail(
				"APPROVAL_REQUIRED",
				"Worker transitions require a durable operation journal.",
			);
		const state = await journal
			.claim({ mutationId, requestDigest })
			.catch(conflict);
		return { mutationId, requestDigest, status: state.status };
	}
	async function adopt(raw: WorkerVersionRef) {
		const parsed = checkWorkerVersionRef({ ...raw });
		if (!parsed.ok) wrong();
		const ref = parsed.value;
		const request = await authorize(ref, "adopt", refPayload(ref));
		await readVersion(request, ref);
		return ref;
	}
	async function upload(raw: WorkerVersionUpload, source: string) {
		const checked = checkWorkerVersionUpload({
			...raw,
			base: { ...raw?.base },
		});
		if (!checked.ok) wrong();
		const input = checked.value;
		const {
			base,
			mainModule,
			moduleDigest,
			operationId,
			expectedDeploymentId,
		} = input;
		if (
			!source ||
			Buffer.byteLength(source) > 10 * 1024 * 1024 ||
			Buffer.from(source, "utf8").toString("utf8") !== source ||
			`sha256:${createHash("sha256").update(source).digest("hex")}` !==
				moduleDigest
		)
			fail(
				"INTEGRITY_MISMATCH",
				"Provide the approved completed UTF-8 module within the upload limit.",
			);
		const desired = { ...input, base: refPayload(base) };
		const requestDigest = stableDigest(["upload", desired]);
		const request = await authorize(base, "upload", desired);
		const previous = await readVersion(request, base, true);
		const { bindings, runtime } = previous;
		if (
			bindings.some(
				(row) =>
					![
						"kv_namespace",
						"d1",
						"r2_bucket",
						"service",
						"durable_object_namespace",
					].includes(row.type),
			) ||
			!isJsonString(runtime.compatibility_date) ||
			!isJsonArray(runtime.compatibility_flags) ||
			!runtime.compatibility_flags.every(isJsonString)
		)
			incompatible();
		const metadata = JSON.stringify({
			main_module: mainModule,
			compatibility_date: runtime.compatibility_date,
			compatibility_flags: runtime.compatibility_flags,
			exports: runtime.exports,
			bindings,
			annotations: { "workers/tag": requestDigest },
		});
		const body = workerModuleMultipart(mainModule, metadata, source);
		if (
			weights(await current(request), base).deploymentId !==
			expectedDeploymentId
		)
			drift();
		const entry = await claim(requestId(base, operationId), requestDigest);
		if (entry.status !== "claimed")
			fail(
				"UNKNOWN_OUTCOME",
				"The version upload was already attempted. Adopt its verified version ID without uploading again.",
			);
		const result = await request("versions", body, true);
		const id = versionId(result?.id);
		if (id === base.versionId) wrong();
		const version = await request(`versions/${id}`);
		if (
			!version ||
			!isJsonObject(version.resources) ||
			!isJsonObject(version.resources.script)
		)
			incomplete();
		const ref = checkWorkerVersionRef({
			...base,
			versionId: id,
			moduleDigest,
			etag: version.resources.script.etag,
		});
		if (!ref.ok) incomplete();
		if (compatibleResources(version, ref.value).classes !== previous.classes)
			incompatible();
		if (
			weights(await current(request), base).deploymentId !==
			expectedDeploymentId
		)
			drift();
		await journal.acknowledge(entry.mutationId, requestDigest);
		return ref.value;
	}

	async function allocate(
		raw: WorkerAllocationStep,
		action: "inspect" | "shift" | "restore",
	) {
		const parsed = checkWorkerAllocationStep({
			...raw,
			previous: { ...raw?.previous },
			candidate: { ...raw?.candidate },
		});
		if (!parsed.ok)
			fail(
				"INVALID_ALLOCATION",
				"Provide both immutable versions, a deployment ID and whole percentages.",
			);
		const step = parsed.value;
		const {
			previous,
			candidate,
			previousPercent,
			candidatePercent,
			expectedDeploymentId,
			operationId,
		} = step;
		if (
			previous.accountId !== candidate.accountId ||
			previous.scriptName !== candidate.scriptName ||
			previous.versionId === candidate.versionId
		)
			wrong();
		if (
			previousPercent + candidatePercent !== 100 ||
			(action === "restore" && previousPercent !== 100) ||
			(action === "shift" && candidatePercent === 0)
		)
			fail(
				"INVALID_ALLOCATION",
				"Traffic must total 100% across the approved versions. Recovery returns 100% to the predecessor.",
			);
		if (previous.bindingsDigest !== candidate.bindingsDigest) incompatible();
		const desired = {
			...step,
			previous: refPayload(previous),
			candidate: refPayload(candidate),
		};
		const requestDigest = stableDigest([action, desired]);
		const request = await authorize(previous, action, desired);
		const prior = await readVersion(request, previous, true);
		const next = await readVersion(request, candidate);
		if (prior.classes !== next.classes) incompatible();
		const marker = `hobo-worker-${requestDigest}`;
		function observe(row: JsonObject, requestedDeploymentId?: string) {
			const live = weights(row, previous, candidate);
			const match =
				live.previousPercent === previousPercent &&
				live.candidatePercent === candidatePercent;
			const advanced = live.deploymentId !== expectedDeploymentId;
			if (
				action !== "inspect" &&
				advanced &&
				(!match ||
					!isJsonObject(row.annotations) ||
					row.annotations["workers/message"] !== marker ||
					(requestedDeploymentId &&
						requestedDeploymentId !== live.deploymentId))
			)
				drift();
			const result = checkWorkerAllocationObservation({
				...live,
				previousVersionId: previous.versionId,
				candidateVersionId: candidate.versionId,
				...(requestedDeploymentId ? { requestedDeploymentId } : undefined),
				status: match ? "observed" : "pending",
			});
			if (!result.ok) incomplete();
			return result.value;
		}
		const initial = observe(await current(request));
		if (action === "inspect") return initial;
		const entry = await claim(requestId(previous, operationId), requestDigest);
		const claimWriter = () =>
			claim(
				JSON.stringify([
					"cloudflare.deployment",
					previous.accountId,
					previous.scriptName,
					expectedDeploymentId,
				]),
				requestDigest,
			);
		if (initial.status === "observed") {
			if (initial.deploymentId !== expectedDeploymentId) {
				const writer = await claimWriter();
				await journal.acknowledge(writer.mutationId, requestDigest);
			}
			await journal.acknowledge(entry.mutationId, requestDigest);
			return initial;
		}
		if (entry.status === "acknowledged") drift();
		const writer = await claimWriter();
		let requestedDeploymentId: string | undefined;
		if (entry.status === "claimed" && writer.status === "claimed") {
			const latest = weights(await current(request), previous, candidate);
			if (
				latest.deploymentId !== expectedDeploymentId ||
				latest.previousPercent !== initial.previousPercent ||
				latest.candidatePercent !== initial.candidatePercent
			)
				drift();
			const versions = [
				{ version_id: previous.versionId, percentage: previousPercent },
				{ version_id: candidate.versionId, percentage: candidatePercent },
			].filter((row) => row.percentage > 0);
			try {
				const created = await request(
					"deployments",
					JSON.stringify({
						strategy: "percentage",
						versions,
						annotations: { "workers/message": marker },
					}),
				);
				requestedDeploymentId = versionId(created?.id);
			} catch (error) {
				if (
					!(error instanceof CloudflareWorkerVersionError) ||
					error.code !== "UNKNOWN_OUTCOME"
				)
					throw error;
			}
		}
		const actual = observe(await current(request), requestedDeploymentId);
		if (actual.status === "observed") {
			await journal.acknowledge(entry.mutationId, requestDigest);
			await journal.acknowledge(writer.mutationId, requestDigest);
		} else {
			await journal.uncertain(entry.mutationId, requestDigest);
			await journal.uncertain(writer.mutationId, requestDigest);
		}
		return actual;
	}
	return {
		adopt,
		upload,
		inspect: (input: WorkerAllocationStep) => allocate(input, "inspect"),
		shift: (input: WorkerAllocationStep) => allocate(input, "shift"),
		restore: (input: WorkerAllocationStep) => allocate(input, "restore"),
	};
}
