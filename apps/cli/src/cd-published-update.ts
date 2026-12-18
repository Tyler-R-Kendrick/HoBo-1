import { constants, createHash, type KeyObject, verify } from "node:crypto";
import type { CdContext, CredentialResolver } from "@hobo/cd-core";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import { parseBudgetPolicyDocumentJson } from "@hobo/core";
import type { DurableEventStore } from "@hobo-labs/core";
import {
	checkPublishedUpdateGroup,
	checkPublishedUpdateMapping,
	checkPublishedUpdatePlan,
	type ParsedPublishedUpdatePlan,
} from "./_generated/cue/hobo/parse.js";
import type {
	PublishedUpdateGroup,
	PublishedUpdateMapping,
	PublishedUpdatePlan,
} from "./_generated/cue/hobo/types.js";
import { createDurableHostingMutationJournal } from "./hosting-mutation-journal.js";
import { isJsonArray, isJsonObject, isJsonString } from "./json.js";

export type {
	PublishedUpdateGroup,
	PublishedUpdateMapping,
	PublishedUpdatePlan,
};

const platforms = ["ios", "android"] as const;
type Platform = (typeof platforms)[number];
type Digest = ReturnType<typeof sha256Digest>;
type Operation = Readonly<{
	operationId: Digest;
	requestDigest: Digest;
	fence: bigint;
}>;
type Client = Readonly<{
	platform: Platform;
	runtimeVersion: string;
	nativeFingerprint: string;
}>;
type SignedManifest = Readonly<{
	bytes: Uint8Array;
	signature: Uint8Array;
	keyId: string;
	algorithm: string;
}>;
type RevisionProof = Readonly<{
	level: "provider-revision-only";
	revision: Readonly<{
		provider: string;
		account: string;
		project: string;
		id: string;
	}>;
}>;
type Compatibility = Readonly<{
	compatibilityDigest: string;
	expiresAt: number;
	recovery: Readonly<{ predecessorId: string; restoreDatabase: false }>;
}>;

export interface PublishedUpdateReader {
	readChannel(
		projectId: string,
		channel: string,
	): Promise<PublishedUpdateMapping>;
	readEligibleHead(
		projectId: string,
		branchId: string,
	): Promise<PublishedUpdateGroup>;
	readPublished(
		projectId: string,
		groupId: string,
		client: Client,
	): Promise<SignedManifest>;
	readServed(
		projectId: string,
		channel: string,
		client: Client,
	): Promise<SignedManifest>;
	readAsset(
		projectId: string,
		updateId: string,
		key: string,
		hash: string,
	): Promise<Uint8Array>;
}

export interface PublishedUpdateHost {
	readonly accountId: string;
	readonly projectId: string;
	readonly credentialRef: string;
	readonly keyId: string;
	readonly signingKey: KeyObject;
	openReader(token: string): Promise<PublishedUpdateReader>;
	verifyRevision(
		group: PublishedUpdateGroup,
		ctx: CdContext,
	): Promise<RevisionProof | undefined>;
	readonly control?: {
		readonly guardsChannelRevision: true;
		readonly guardsEligibleHeads: true;
		compatibility(
			plan: PublishedUpdatePlan,
			ctx: CdContext,
		): Promise<Compatibility | undefined>;
		previouslyObserved(
			group: PublishedUpdateGroup,
			ctx: CdContext,
		): Promise<boolean>;
		authorize(
			plan: PublishedUpdatePlan,
			operation: Operation,
			ctx: CdContext,
		): Promise<boolean>;
		compareAndSet(
			plan: PublishedUpdatePlan,
			operation: Operation,
			token: string,
		): Promise<"accepted" | "conflict">;
	};
}

type Reason =
	| "UNSUPPORTED"
	| "INCOMPATIBLE"
	| "INTEGRITY_MISMATCH"
	| "UNTRUSTED_PUBLISHER"
	| "WRONG_TARGET"
	| "STALE_PLAN"
	| "RECOVERY_UNAVAILABLE"
	| "APPROVAL_REQUIRED"
	| "UNKNOWN_OUTCOME"
	| "INSUFFICIENT_EVIDENCE";
export class PublishedUpdateError extends Error {
	constructor(
		readonly code: Reason,
		message: string,
	) {
		super(message);
		this.name = "PublishedUpdateError";
	}
}
function fail(code: Reason, message: string): never {
	throw new PublishedUpdateError(code, message);
}
function wrong(): never {
	return fail(
		"WRONG_TARGET",
		"Verify the owner account, project, channel and exact update group IDs.",
	);
}
function incompatible(): never {
	return fail(
		"INCOMPATIBLE",
		"Keep the installed native ABI and runtime version for each platform. A binary change requires a separately approved release.",
	);
}
function stale(): never {
	return fail(
		"STALE_PLAN",
		"The channel or eligible branch head changed. Inspect again before approving.",
	);
}
function integrity(): never {
	return fail(
		"INTEGRITY_MISMATCH",
		"The published update manifest or a required asset differs from the approved digest.",
	);
}
function untrusted(): never {
	return fail(
		"UNTRUSTED_PUBLISHER",
		"Verify the signed Expo manifest and pinned publisher key.",
	);
}
function incomplete(): never {
	return fail(
		"INSUFFICIENT_EVIDENCE",
		"Could not independently verify the published update.",
	);
}
function uncertain(): never {
	return fail(
		"UNKNOWN_OUTCOME",
		"Reconcile the original operation using channel and served manifest evidence.",
	);
}
function digest(subject: string) {
	return sha256Digest(Buffer.from(subject, "utf8"));
}
function sameClient(group: PublishedUpdateGroup, client: Client) {
	const expected = group[client.platform];
	return (
		expected &&
		expected.runtimeVersion === client.runtimeVersion &&
		expected.nativeFingerprint === client.nativeFingerprint
	);
}
function clientFor(group: PublishedUpdateGroup, platform: Platform) {
	const { runtimeVersion, nativeFingerprint } = group[platform];
	return { platform, runtimeVersion, nativeFingerprint };
}
function groupKey(group: PublishedUpdateGroup) {
	return [
		group.projectId,
		group.branchId,
		group.headRevision,
		group.groupId,
		...platforms.flatMap((platform) => {
			const pin = group[platform];
			return [
				platform,
				pin.runtimeVersion,
				pin.nativeFingerprint,
				pin.updateId,
				pin.manifestDigest,
			];
		}),
	];
}
function requestDigest(plan: ParsedPublishedUpdatePlan) {
	const channel = plan.current;
	return digest(
		JSON.stringify([
			"expo",
			plan.tenant,
			plan.accountId,
			plan.action,
			channel.projectId,
			channel.channel,
			channel.branchId,
			channel.revision,
			groupKey(plan.previous),
			groupKey(plan.selected),
			plan.compatibilityDigest,
			plan.signingKeyDigest,
		]),
	);
}
async function verifiedManifest(
	host: PublishedUpdateHost,
	reader: PublishedUpdateReader,
	group: PublishedUpdateGroup,
	platform: Platform,
	response: SignedManifest,
) {
	const expected = group[platform];
	if (
		!response.bytes.byteLength ||
		response.bytes.byteLength > 262144 ||
		response.signature.byteLength > 1024 ||
		response.algorithm !== "rsa-v1_5-sha256" ||
		response.keyId !== host.keyId
	)
		untrusted();
	const bytes = Uint8Array.from(response.bytes);
	if (
		!verify(
			"RSA-SHA256",
			bytes,
			{ key: host.signingKey, padding: constants.RSA_PKCS1_PADDING },
			response.signature,
		)
	)
		untrusted();
	if (sha256Digest(bytes) !== expected.manifestDigest) integrity();
	const manifest = parseBudgetPolicyDocumentJson(
		new TextDecoder("utf8", { fatal: true }).decode(bytes),
	);
	if (
		!isJsonObject(manifest) ||
		manifest.id !== expected.updateId ||
		!isJsonObject(manifest.extra) ||
		!isJsonObject(manifest.extra.eas) ||
		manifest.extra.eas.projectId !== group.projectId
	)
		wrong();
	if (manifest.runtimeVersion !== expected.runtimeVersion) incompatible();
	if (!isJsonArray(manifest.assets) || manifest.assets.length > 1023)
		integrity();
	const keys = new Set<string>();
	let remaining = 256 * 1024 * 1024;
	for (const asset of [manifest.launchAsset, ...manifest.assets]) {
		if (
			!isJsonObject(asset) ||
			!isJsonString(asset.key) ||
			!/^[a-zA-Z0-9_][a-zA-Z0-9_+.-]{0,255}$/u.test(asset.key) ||
			keys.has(asset.key) ||
			!isJsonString(asset.hash) ||
			!/^[a-zA-Z0-9_-]{43}$/.test(asset.hash) ||
			!isJsonString(asset.url)
		)
			integrity();
		const url = new URL(asset.url);
		if (url.protocol !== "https:" || url.username || url.password || url.hash)
			integrity();
		keys.add(asset.key);
		const data = await reader.readAsset(
			group.projectId,
			expected.updateId,
			asset.key,
			asset.hash,
		);
		remaining -= data.byteLength;
		if (
			remaining < 0 ||
			data.byteLength > 64 * 1024 * 1024 ||
			!data.byteLength ||
			createHash("sha256").update(data).digest("base64url") !== asset.hash
		)
			integrity();
	}
	return expected.updateId;
}

function publishedUpdateReader(
	host: PublishedUpdateHost,
	credentials: CredentialResolver,
	tenant: string,
	readOnly = false,
) {
	const control =
		!readOnly &&
		host.control?.guardsChannelRevision === true &&
		host.control.guardsEligibleHeads === true
			? host.control
			: undefined;
	function planFor(raw: PublishedUpdatePlan) {
		const checked = checkPublishedUpdatePlan(structuredClone(raw));
		if (!checked.ok) wrong();
		const plan = checked.value;
		const { current, previous, selected } = plan;
		if (
			plan.tenant !== tenant ||
			host.accountId !== plan.accountId ||
			host.projectId !== current.projectId ||
			previous.projectId !== current.projectId ||
			selected.projectId !== current.projectId ||
			previous.branchId !== current.branchId ||
			selected.branchId === current.branchId ||
			selected.groupId === previous.groupId ||
			selected.ios.updateId === selected.android.updateId ||
			previous.ios.updateId === previous.android.updateId
		)
			wrong();
		if (
			host.signingKey.type !== "public" ||
			host.signingKey.asymmetricKeyType !== "rsa" ||
			(host.signingKey.asymmetricKeyDetails?.modulusLength ?? 0) < 2048 ||
			sha256Digest(host.signingKey.export({ type: "spki", format: "der" })) !==
				plan.signingKeyDigest
		)
			untrusted();
		for (const platform of platforms)
			if (!sameClient(selected, clientFor(previous, platform))) incompatible();
		return plan;
	}
	async function owner(ctx: CdContext, scope: string) {
		if (
			ctx.tenant !== tenant ||
			!ctx.principal.id ||
			ctx.signal?.aborted ||
			!/^owner:\/\/[a-zA-Z0-9_-]{1,128}$/.test(host.credentialRef)
		)
			wrong();
		const result = await credentials
			.resolve(host.credentialRef, scope)
			.catch(() => undefined);
		if (!result?.token || /[\r\n]/.test(result.token))
			fail("APPROVAL_REQUIRED", "A scoped Expo owner session is required.");
		return result.token;
	}
	async function channel(
		plan: PublishedUpdatePlan,
		reader: PublishedUpdateReader,
	) {
		const { current } = plan;
		const record = checkPublishedUpdateMapping(
			structuredClone(
				await reader.readChannel(current.projectId, current.channel),
			),
		);
		if (
			!record.ok ||
			record.value.projectId !== current.projectId ||
			record.value.channel !== current.channel
		)
			wrong();
		return record.value;
	}
	async function head(
		group: PublishedUpdateGroup,
		reader: PublishedUpdateReader,
	) {
		const record = checkPublishedUpdateGroup(
			await reader.readEligibleHead(group.projectId, group.branchId),
		);
		if (
			!record.ok ||
			JSON.stringify(groupKey(record.value)) !== JSON.stringify(groupKey(group))
		)
			stale();
	}
	async function observed(
		plan: ParsedPublishedUpdatePlan,
		ctx: CdContext,
		mode: "before" | "after",
	) {
		const reader = await host.openReader(await owner(ctx, "cd:source:read"));
		const { current, previous, selected } = plan;
		const mapping = await channel(plan, reader);
		const serving = mode === "before" ? previous : selected;
		if (
			mapping.branchId !== serving.branchId ||
			(mode === "before") !== (mapping.revision === current.revision)
		)
			stale();
		for (const group of [previous, selected]) {
			await head(group, reader);
			const proof = await host.verifyRevision(structuredClone(group), ctx);
			if (
				proof?.level !== "provider-revision-only" ||
				proof.revision.provider !== "expo" ||
				proof.revision.account !== plan.accountId ||
				proof.revision.project !== current.projectId ||
				proof.revision.id !== group.groupId
			)
				untrusted();
			for (const platform of platforms) {
				ctx.signal?.throwIfAborted();
				const document = await reader.readPublished(
					group.projectId,
					group.groupId,
					clientFor(group, platform),
				);
				await verifiedManifest(host, reader, group, platform, document);
			}
		}
		for (const platform of platforms) {
			const document = await reader.readServed(
				current.projectId,
				current.channel,
				clientFor(serving, platform),
			);
			await verifiedManifest(host, reader, serving, platform, document);
		}
		await head(previous, reader);
		await head(selected, reader);
		const latest = await channel(plan, reader);
		if (
			latest.branchId !== mapping.branchId ||
			latest.revision !== mapping.revision
		)
			stale();
		ctx.signal?.throwIfAborted();
		return digest(
			JSON.stringify([
				requestDigest(plan),
				mapping.revision,
				groupKey(serving),
			]),
		);
	}
	async function inspect(raw: PublishedUpdatePlan, ctx: CdContext) {
		try {
			const plan = planFor(raw);
			const evidenceDigest = await observed(plan, ctx, "before");
			const operations = control
				? (["inspect", plan.action] as const)
				: (["inspect"] as const);
			const actions = platforms.flatMap((os) =>
				operations.map(
					(operation) =>
						({
							operation,
							type: "expo",
							subject: "revision",
							os,
							arch: "universal",
							runtime: plan.selected[os].runtimeVersion,
							approvalScope: "release.production",
							mediaType: "application/expo+json",
							unit: "devices",
							percentages: [100],
							assurance: "provider-revision",
							recovery: control ? "restore" : "unavailable",
						}) as const,
				),
			);
			return {
				projectId: plan.current.projectId,
				channel: plan.current.channel,
				group: plan.selected,
				actions,
				evidenceDigest,
				decision: control ? "guarded" : "UNSUPPORTED",
			} as const;
		} catch (error) {
			if (error instanceof PublishedUpdateError) throw error;
			return incomplete();
		}
	}
	async function observeClient(
		raw: PublishedUpdatePlan,
		client: Client,
		ctx: CdContext,
	) {
		try {
			const plan = planFor(raw);
			if (
				!platforms.includes(client.platform) ||
				!sameClient(plan.selected, client)
			)
				return { status: "incompatible" } as const;
			const reader = await host.openReader(await owner(ctx, "cd:source:read"));
			const active = await channel(plan, reader);
			if (
				active.branchId !== plan.selected.branchId ||
				active.revision === plan.current.revision
			)
				stale();
			await head(plan.selected, reader);
			const response = await reader.readServed(
				active.projectId,
				active.channel,
				client,
			);
			const updateId = await verifiedManifest(
				host,
				reader,
				plan.selected,
				client.platform,
				response,
			);
			await head(plan.selected, reader);
			const latest = await channel(plan, reader);
			if (
				latest.revision !== active.revision ||
				latest.branchId !== active.branchId
			)
				stale();
			ctx.signal?.throwIfAborted();
			return { status: "served", updateId } as const;
		} catch (error) {
			if (error instanceof PublishedUpdateError) throw error;
			return incomplete();
		}
	}
	return { inspect, observeClient, control, owner, planFor, observed };
}

export function inspectPublishedUpdate(
	host: Omit<PublishedUpdateHost, "control">,
	credentials: CredentialResolver,
	plan: PublishedUpdatePlan,
	ctx: CdContext,
) {
	return publishedUpdateReader(host, credentials, ctx.tenant, true).inspect(
		plan,
		ctx,
	);
}

export function createPublishedUpdateAdapter(
	host: PublishedUpdateHost,
	credentials: CredentialResolver,
	store: DurableEventStore,
	tenant: string,
) {
	const { inspect, observeClient, control, owner, planFor, observed } =
		publishedUpdateReader(host, credentials, tenant);
	function operation(raw: PublishedUpdatePlan) {
		const plan = planFor(raw);
		const request = requestDigest(plan);
		const bind = (ref: Operation, ctx: CdContext) => {
			if (
				ctx.tenant !== tenant ||
				!ctx.principal.id ||
				ref.requestDigest !== request ||
				!/^sha256:[a-f0-9]{64}$/.test(ref.operationId) ||
				ref.fence < 1n
			)
				wrong();
			const journal = createDurableHostingMutationJournal({
				store,
				tenantId: tenant,
				actor: ctx.principal,
				fenceToken: ref.fence,
				nowMs: ctx.now,
			});
			const mutationId = JSON.stringify([
				"expo",
				plan.accountId,
				plan.current.projectId,
				plan.current.channel,
				plan.current.revision,
			]);
			const binding = {
				mutationId,
				requestDigest: digest(JSON.stringify([ref.operationId, request])),
			};
			return { journal, binding };
		};
		async function observe(ref: Operation, ctx: CdContext) {
			try {
				const { journal, binding } = bind(ref, ctx);
				const entry = await journal.inspect?.(binding);
				if (!entry || entry.status === "missing")
					return { status: "unknown" } as const;
				const evidenceDigest = await observed(plan, ctx, "after");
				await journal.acknowledge(binding.mutationId, binding.requestDigest);
				return { status: "accepted", evidenceDigest } as const;
			} catch {
				return { status: "unknown" } as const;
			}
		}
		async function send(ref: Operation, ctx: CdContext) {
			if (!control)
				fail(
					"UNSUPPORTED",
					"This Expo connection cannot atomically guard the channel revision and both eligible branch heads. Inspection only.",
				);
			let attempted = false;
			try {
				const { journal, binding } = bind(ref, ctx);
				const status = await journal.inspect?.(binding);
				if (status && status.status !== "missing") {
					const result = await observe(ref, ctx);
					if (result.status === "accepted") return result.evidenceDigest;
					return uncertain();
				}
				await observed(plan, ctx, "before");
				const compatibility = await control.compatibility(
					structuredClone(plan),
					ctx,
				);
				if (
					!compatibility ||
					compatibility.compatibilityDigest !== plan.compatibilityDigest ||
					!Number.isSafeInteger(compatibility.expiresAt) ||
					compatibility.expiresAt <= ctx.now() ||
					compatibility.recovery.predecessorId !== plan.previous.groupId ||
					compatibility.recovery.restoreDatabase !== false
				)
					incompatible();
				if (
					plan.action === "restore" &&
					!(await control.previouslyObserved(
						structuredClone(plan.selected),
						ctx,
					))
				)
					fail(
						"RECOVERY_UNAVAILABLE",
						"Recover only to a previously observed compatible update group.",
					);
				const token = await owner(ctx, `cd:expo:${plan.action}`);
				if (!(await control.authorize(structuredClone(plan), { ...ref }, ctx)))
					fail(
						"APPROVAL_REQUIRED",
						"Review this exact channel operation and target group.",
					);
				const receipt = await journal.claim(binding);
				if (receipt.status !== "claimed") return uncertain();
				ctx.signal?.throwIfAborted();
				if (compatibility.expiresAt <= ctx.now()) incompatible();
				attempted = true;
				const changed = await control.compareAndSet(
					structuredClone(plan),
					{ ...ref },
					token,
				);
				if (changed === "conflict") stale();
				if (changed !== "accepted") return uncertain();
				const result = await observe(ref, ctx);
				if (result.status !== "accepted") return uncertain();
				return result.evidenceDigest;
			} catch (error) {
				if (error instanceof PublishedUpdateError) throw error;
				if (attempted) return uncertain();
				return incomplete();
			}
		}
		return {
			requestDigest: request,
			idempotent: false,
			observe,
			send,
		} as const;
	}
	return { inspect, operation, observeClient };
}
