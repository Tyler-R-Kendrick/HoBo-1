import type {
	CdContext,
	Digest,
	Outcome,
	ReconcilerLease,
} from "@hobo/cd-core";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import { canonicalJson, type ResourceMutationJournal } from "@hobo-labs/core";
import { z } from "zod";
import type { MachineRelease } from "./cd-machine.js";
import type { StoreRequest } from "./cd-native.js";
import { cloneAsJson, type JsonValue } from "./json.js";

const hash = (value: JsonValue) =>
	sha256Digest(Buffer.from(canonicalJson(value)));
const fingerprint = z.string().regex(/^sha256:[0-9a-f]{64}$/u);
const version = z.number().int().positive().max(2100000000);
const code = z
	.string()
	.regex(/^[1-9][0-9]{0,9}$/u)
	.refine((value) => version.safeParse(Number(value)).success);
const editId = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/u);
const releaseEntry = z
	.object({
		versionCodes: z.array(code).min(1),
		status: z.enum(["draft", "completed", "halted", "inProgress"]),
	})
	.catchall(z.json());
const track = z.strictObject({
	track: z.literal("internal"),
	releases: z.array(releaseEntry).default([]),
});
const edit = z.object({
	id: editId,
	expiryTimeSeconds: z.string().regex(/^[0-9]{1,12}$/u),
});
const bundle = z.object({
	versionCode: version,
	sha256: z.string().regex(/^[0-9a-f]{64}$/u),
});
const bundles = z.object({ bundles: z.array(bundle).default([]) });
const generated = z.object({
	generatedApks: z
		.array(
			z.object({
				certificateSha256Hash: z.string().regex(/^[0-9a-fA-F]{64}$/u),
			}),
		)
		.default([]),
});

export const playVersionTarget = z.strictObject({
	type: z.literal("google-play"),
	account: z.string().regex(/^[0-9]{1,32}$/u),
	packageName: z
		.string()
		.regex(/^[a-zA-Z][\w]*(?:\.[a-zA-Z][\w]*)+$/u)
		.max(223),
	track: z.literal("internal"),
	credentialRef: z.string().regex(/^owner:\/\/[a-zA-Z0-9_-]{1,96}$/u),
	formFactor: z.literal("phone"),
	variant: z.literal("aab"),
	versionCode: version,
	appSigningCertificate: fingerprint,
	uploadCertificate: fingerprint,
	payload: fingerprint,
	allowUpload: z.boolean(),
	editId,
	expectedTrack: track,
});
export type PlayVersionTarget = z.input<typeof playVersionTarget>;
type Target = z.output<typeof playVersionTarget>;
type Plan = Readonly<{
	tenant: string;
	planDigest: Digest;
	generation: number;
	expiresAt: number;
}>;
type Operation = Readonly<{
	plan: Plan;
	targetId: Digest;
	stepId: string;
	action: string;
	requestDigest: Digest;
	idempotencyKey: string;
}>;
type Observation =
	| Readonly<{ status: "accepted"; evidenceDigest: Digest }>
	| Readonly<{ status: "unknown" }>;
type Provider = Readonly<{
	idempotent: false;
	observe: () => Promise<Observation>;
	send: () => Promise<Digest>;
}>;
export interface PlayBindings {
	readonly plan: Plan;
	readonly lease: ReconcilerLease;
	readonly ctx: CdContext;
	readonly mutationJournal: ResourceMutationJournal;
	authorize(target: Readonly<Target>, ctx: CdContext): Promise<boolean>;
	verifySignedAab(
		bytes: Uint8Array,
		ctx: CdContext,
	): Promise<
		| Readonly<{
				level: "producer-verified";
				digest: Digest;
				evidenceDigest: Digest;
				expiresAt: number;
				packageName: string;
				versionCode: number;
				uploadCertificate: Digest;
		  }>
		| undefined
	>;
	perform(
		operation: Operation,
		lease: ReconcilerLease,
		provider: Provider,
		ctx: CdContext,
	): Promise<Outcome<Readonly<{ status: string; evidenceDigest?: Digest }>>>;
}
export type PlayVersionStatus =
	| "blocked"
	| "uncertain"
	| "processing"
	| "available";
export class MissingPlayEdit extends Error {}

function desiredTrack(target: Target) {
	const next = structuredClone(target.expectedTrack);
	const completed = next.releases.filter(
		(entry) => entry.status === "completed",
	);
	if (completed.length > 1) throw new Error("ambiguous internal release");
	const requested = String(target.versionCode);
	if (
		next.releases.some(
			(entry) =>
				entry.versionCodes.includes(requested) && entry.status !== "completed",
		)
	)
		throw new Error("conflicting internal release");
	const current = completed[0];
	if (!current)
		next.releases.push({ status: "completed", versionCodes: [requested] });
	else if (!current.versionCodes.includes(requested))
		current.versionCodes.push(requested);
	return next;
}

export async function reconcilePlayVersion(
	raw: PlayVersionTarget,
	release: MachineRelease,
	bindings: PlayBindings,
	connect: (credentialRef: string) => Promise<StoreRequest>,
): Promise<PlayVersionStatus> {
	const parsed = playVersionTarget.safeParse(raw);
	const { ctx, lease, plan, mutationJournal: journal } = bindings;
	if (
		!parsed.success ||
		!ctx.tenant ||
		ctx.tenant !== plan.tenant ||
		lease.fence !== release.fence ||
		!ctx.principal.id ||
		journal.persistence !== "durable-cas" ||
		!journal.inspect ||
		!release.app.entry.length ||
		release.app.entry.length > 512 * 1024 * 1024 ||
		release.app.spec.kind !== "android" ||
		!release.app.spec.entry.endsWith(".aab")
	)
		return "blocked";
	const target = parsed.data;
	const bytes = Uint8Array.from(release.app.entry);
	if (sha256Digest(bytes) !== target.payload) return "blocked";
	let dispatched = false;
	try {
		const proof = await bindings.verifySignedAab(bytes.slice(), ctx);
		if (
			proof?.level !== "producer-verified" ||
			!fingerprint.safeParse(proof.evidenceDigest).success ||
			proof.digest !== target.payload ||
			proof.uploadCertificate !== target.uploadCertificate ||
			proof.packageName !== target.packageName ||
			proof.versionCode !== target.versionCode ||
			!Number.isSafeInteger(proof.expiresAt)
		)
			return "blocked";
		const expires = Math.min(
			plan.expiresAt,
			lease.expiresAtMs,
			proof.expiresAt,
		);
		const authorized = async () =>
			!release.signal.aborted &&
			!ctx.signal?.aborted &&
			ctx.now() < expires &&
			(await bindings.authorize(structuredClone(target), ctx));
		if (!(await authorized())) return "blocked";
		const desired = desiredTrack(target);
		const versions = desired.releases.flatMap((entry) => entry.versionCodes);
		if (new Set(versions).size !== versions.length) return "blocked";
		const original = hash(target.expectedTrack);
		const expected = hash(desired);
		const root = `/androidpublisher/v3/applications/${target.packageName}`;
		const edits = `${root}/edits`;
		const current = `${edits}/${target.editId}`;
		const targetId = hash([
			ctx.tenant,
			target.account,
			target.packageName,
			target.variant,
			target.formFactor,
			target.track,
			target.appSigningCertificate,
		]);
		const identity = [targetId, target.versionCode];
		const requestDigest = hash([
			...identity,
			target.editId,
			target.payload,
			target.uploadCertificate,
			proof.evidenceDigest,
			target.allowUpload,
			original,
			expected,
			release.freight,
		]);
		const operation = {
			plan,
			targetId,
			stepId: "play-internal",
			action: "publish",
			requestDigest,
			idempotencyKey: hash(identity),
		};
		const connectStore = await connect(target.credentialRef);
		const request: StoreRequest = async (method, path, body) => {
			if (!(await authorized())) throw new Error("Play authority expired");
			if (method !== "GET") dispatched = true;
			return connectStore(method, path, body);
		};
		function step(name: string) {
			return {
				mutationId: canonicalJson([
					"play.internal/v1",
					...identity,
					target.editId,
					target.payload,
					original,
					expected,
					versions,
					name,
				]),
				requestDigest,
			};
		}
		if (step("validation").mutationId.length > 2048) return "blocked";
		async function once(name: string, run: () => Promise<void>) {
			const phase = step(name);
			const claim = await journal.claim(phase);
			if (claim.status === "acknowledged") return;
			if (claim.status !== "claimed")
				throw new Error("unconfirmed Play action");
			try {
				await run();
				await journal.acknowledge(phase.mutationId, requestDigest);
			} catch {
				await journal.uncertain(phase.mutationId, requestDigest);
				throw new Error("unconfirmed Play action");
			}
		}
		const active = (value: JsonValue) => {
			const found = edit.parse(value);
			if (Number(found.expiryTimeSeconds) * 1000 <= ctx.now())
				throw new Error("expired Play edit");
			return found.id;
		};
		const requireTrack = async (path: string, expectedDigest: Digest) => {
			const actual = track.parse(
				await request("GET", `${path}/tracks/internal`),
			);
			if (hash(actual) !== expectedDigest) throw new Error("stale Play track");
		};
		const present = async (path: string) => {
			const matches = bundles
				.parse(await request("GET", `${path}/bundles`))
				.bundles.filter((item) => item.versionCode === target.versionCode);
			if (
				matches.length > 1 ||
				(matches[0] && `sha256:${matches[0].sha256}` !== target.payload)
			)
				throw new Error("conflicting Play version");
			return matches.length === 1;
		};
		const receipt = hash([requestDigest, expected, "internal-membership"]);
		const confirm = async () => {
			await once("readback", async () => {
				const fresh = active(await request("POST", edits, {}));
				if (fresh === target.editId) throw new Error("stale Play snapshot");
				const path = `${edits}/${fresh}`;
				try {
					await requireTrack(path, expected);
					if (!(await present(path))) throw new Error("bundle not confirmed");
				} finally {
					await request("DELETE", path);
				}
			});
			return receipt;
		};
		const send = async () => {
			if (active(await request("GET", current)) !== target.editId)
				throw new Error("different edit");
			await requireTrack(current, original);
			if (!(await present(current))) {
				if (!target.allowUpload) throw new Error("missing upload approval");
				await once("upload", async () => {
					const uploaded = bundle.parse(
						await request(
							"POST",
							`/upload${current}/bundles?uploadType=media`,
							bytes,
						),
					);
					if (
						uploaded.versionCode !== target.versionCode ||
						`sha256:${uploaded.sha256}` !== target.payload
					)
						throw new Error("wrong uploaded bundle");
				});
				if (!(await present(current))) throw new Error("upload unconfirmed");
			}
			await requireTrack(current, original);
			if (original !== expected)
				await once("track", async () => {
					const changed = track.parse(
						await request(
							"PUT",
							`${current}/tracks/internal`,
							cloneAsJson(desired),
						),
					);
					if (hash(changed) !== expected)
						throw new Error("track update did not match");
				});
			await once("validation", async () => {
				const validated = active(await request("POST", `${current}:validate`));
				if (validated !== target.editId)
					throw new Error("different validated edit");
			});
			await requireTrack(current, expected);
			if (!(await present(current))) throw new Error("Play version changed");
			await once("commit", async () => {
				z.object({ id: z.literal(target.editId) }).parse(
					await request("POST", `${current}:commit`),
				);
			});
			return confirm();
		};
		const observe = async (): Promise<Observation> => {
			const commit = await journal.inspect?.(step("commit"));
			if (!commit || commit.status === "missing") return { status: "unknown" };
			if (commit.status === "uncertain") {
				try {
					await request("GET", current);
					return { status: "unknown" };
				} catch (error) {
					if (!(error instanceof MissingPlayEdit)) return { status: "unknown" };
				}
			}
			return { status: "accepted", evidenceDigest: await confirm() };
		};
		if (!release.write) {
			const existing = await journal.inspect(step("readback"));
			if (existing.status !== "acknowledged")
				return existing.status === "missing" ? "processing" : "uncertain";
		} else {
			const outcome = await bindings.perform(
				operation,
				lease,
				{ idempotent: false, send, observe },
				ctx,
			);
			if (!outcome.ok)
				return outcome.reasons[0]?.code === "UNKNOWN_OUTCOME"
					? "uncertain"
					: "blocked";
			if (
				outcome.value.status !== "accepted" ||
				outcome.value.evidenceDigest !== receipt
			)
				return "uncertain";
		}
		const state = generated.parse(
			await request("GET", `${root}/generatedApks/${target.versionCode}`),
		);
		if (!state.generatedApks.length) return "processing";
		return state.generatedApks.some(
			(item) =>
				`sha256:${item.certificateSha256Hash.toLowerCase()}` ===
				target.appSigningCertificate,
		)
			? "available"
			: "blocked";
	} catch {
		return dispatched ? "uncertain" : "blocked";
	}
}
