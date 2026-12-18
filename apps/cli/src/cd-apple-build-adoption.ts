import type { CredentialResolver } from "@hobo/cd-core";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import { ociLatin1Transport } from "@hobo/cloud-oci-registry";
import type { HttpTransport } from "@hobo-labs/core";
import { z } from "zod";
import type { StoreRequest } from "./cd-native.js";
import {
	groupPath,
	sendTestFlight,
	testFlightFields,
	testFlightUploads,
	verifyTestFlightFile,
} from "./cd-testflight.js";

const id = testFlightFields.id;
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
const version = testFlightFields.version;
const identity = {
	issuerId: z.string().uuid(),
	teamId: z.string().regex(/^[A-Z0-9]{10}$/u),
	appId: z.string().regex(/^[1-9][0-9]{0,18}$/u),
	bundleId: z
		.string()
		.max(255)
		.regex(/^[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+$/u),
	platform: z.literal("IOS"),
	marketingVersion: version,
	build: version,
	audience: z.literal("internal"),
	internalGroup: id,
	credentialRef: testFlightFields.credentialRef,
};
export const appleBuildTarget = z.union([
	z.strictObject({
		...identity,
		mode: z.literal("adopt").optional(),
		buildId: id,
	}),
	z.strictObject({
		...identity,
		mode: z.literal("upload"),
		digest,
		signingEvidenceDigest: digest,
		uploadHosts: testFlightFields.uploadHosts,
	}),
]);
export type AppleBuildTarget = z.infer<typeof appleBuildTarget>;
type Upload = Extract<AppleBuildTarget, { mode: "upload" }>;
type Digest = `sha256:${string}`;
type Evidence =
	| { status: "accepted"; evidenceDigest: Digest }
	| { status: "unknown" };
type Status = "running" | "uncertain" | "accepted" | "cancelled";

export type AppleBuildHost = Readonly<{
	tenant: string;
	camp: string;
	environment: string;
	identity: Readonly<{
		tenant: string;
		camp: string;
		issuerId: string;
		teamId: string;
		appId: string;
		credentialRef: string;
	}>;
	http: HttpTransport;
	credentials: CredentialResolver;
	signal: AbortSignal;
	now: () => number;
	write: boolean;
	verifyIpa(
		target: Upload,
		bytes: Uint8Array,
	): Promise<
		| Readonly<{
				level: "producer-verified";
				digest: Digest;
				evidenceDigest: Digest;
				expiresAt: number;
				signing: Readonly<{
					teamId: string;
					bundleId: string;
					platform: "IOS";
					marketingVersion: string;
					build: string;
					digest: Digest;
					evidenceDigest: Digest;
					expiresAt: number;
				}>;
		  }>
		| undefined
	>;
	perform(
		operation: Readonly<{
			action: "assign" | "upload";
			requestDigest: Digest;
			idempotencyKey: Digest;
		}>,
		provider: Readonly<{
			idempotent: false;
			observe(): Promise<Evidence>;
			send(): Promise<Digest>;
		}>,
	): Promise<{ ok: true; value: { status: Status } } | { ok: false }>;
}>;
export type AppleBuildBindings = Pick<
	AppleBuildHost,
	"identity" | "verifyIpa" | "perform"
>;
type Reason =
	| "WRONG_TARGET"
	| "INCOMPATIBLE"
	| "UNTRUSTED_PUBLISHER"
	| "INTEGRITY_MISMATCH"
	| "AMBIGUOUS"
	| "COMPLIANCE_REQUIRED"
	| "APPROVAL_REQUIRED"
	| "INCOMPLETE_EVIDENCE";
export type AppleBuildObservation =
	| { state: "blocked"; reason: Reason }
	| { state: "uncertain"; reason: "UNKNOWN_OUTCOME" }
	| { state: "pending"; reason: "THROTTLED"; retryAfterSeconds: number }
	| {
			state: "pending";
			reason: "PROCESSING" | "ASSIGNING";
			uploadedDigest?: string;
			providerRevision?: string;
	  }
	| { state: "available"; providerRevision: string; uploadedDigest?: string };

export class StoreThrottle extends Error {
	constructor(readonly retryAfter: string | undefined) {
		super("Store throttled");
	}
}
class Refusal extends Error {
	constructor(readonly reason: Reason) {
		super(reason);
	}
}
function requireEvidence(verified: boolean, reason: Reason): asserts verified {
	if (!verified) throw new Refusal(reason);
}
const hash = (fields: readonly string[]) =>
	sha256Digest(Buffer.from(JSON.stringify(fields)));
const uncertain = { state: "uncertain", reason: "UNKNOWN_OUTCOME" } as const;
const page = z.object({
	data: z.array(z.object({ id })).max(200),
	links: z.object({ next: z.string().nullish() }).optional(),
});
const origin = "https://api.appstoreconnect.apple.com";

async function* pages(request: StoreRequest, path: string) {
	const start = new URL(path, origin);
	const visited = new Set<string>();
	let cursor = path;
	for (let i = 0; i < 5; i++) {
		requireEvidence(!visited.has(cursor), "INCOMPLETE_EVIDENCE");
		visited.add(cursor);
		const raw = await request("GET", cursor);
		const result = page.parse(raw);
		yield raw;
		if (!result.links?.next) return;
		const next = new URL(result.links.next, origin);
		requireEvidence(
			next.origin === origin &&
				!next.username &&
				!next.password &&
				!next.hash &&
				next.pathname === start.pathname,
			"WRONG_TARGET",
		);
		for (const [k, v] of start.searchParams)
			requireEvidence(
				next.searchParams.get(k) === v &&
					next.searchParams.getAll(k).length === 1,
				"WRONG_TARGET",
			);
		for (const k of next.searchParams.keys())
			requireEvidence(
				start.searchParams.has(k) || k === "cursor" || k === "offset",
				"WRONG_TARGET",
			);
		cursor = next.pathname + next.search;
	}
	throw new Refusal("INCOMPLETE_EVIDENCE");
}
const buildPage = z.object({
	data: z.array(z.object({ id, type: z.literal("builds") })),
});
async function existingBuild(request: StoreRequest, t: AppleBuildTarget) {
	const query = new URLSearchParams({
		"filter[app]": t.appId,
		"filter[version]": t.build,
		"filter[preReleaseVersion.version]": t.marketingVersion,
		"filter[preReleaseVersion.platform]": t.platform,
		limit: "200",
	});
	let found: string | undefined;
	for await (const result of pages(request, `/v1/builds?${query}`)) {
		for (const row of buildPage.parse(result).data) {
			requireEvidence(!found, "AMBIGUOUS");
			found = row.id;
		}
	}
	return found;
}
async function buildReady(
	request: StoreRequest,
	t: AppleBuildTarget,
	buildId: string,
	now: () => number,
) {
	const path = `/v1/builds/${buildId}`;
	const result = z
		.object({
			data: z.object({
				type: z.literal("builds"),
				id: z.literal(buildId),
				attributes: z.object({
					version: z.literal(t.build),
					processingState: z.string(),
					expired: z.boolean(),
					expirationDate: z.string().datetime({ offset: true }).nullish(),
					usesNonExemptEncryption: z.boolean().nullish(),
				}),
				relationships: z.object({
					app: z.object({
						data: z.object({ id: z.literal(t.appId), type: z.literal("apps") }),
					}),
					preReleaseVersion: z.object({
						data: z.object({ id, type: z.literal("preReleaseVersions") }),
					}),
				}),
			}),
			included: z.array(
				z.object({
					type: z.string(),
					id,
					attributes: z.object({
						version: z.string().optional(),
						platform: z.string().optional(),
					}),
				}),
			),
		})
		.parse(await request("GET", `${path}?include=app,preReleaseVersion`));
	const prerelease = result.included.filter(
		(row) =>
			row.type === "preReleaseVersions" &&
			row.id === result.data.relationships.preReleaseVersion.data.id,
	);
	requireEvidence(
		prerelease.length === 1 &&
			prerelease[0]?.attributes.version === t.marketingVersion &&
			prerelease[0].attributes.platform === t.platform,
		"WRONG_TARGET",
	);
	const a = result.data.attributes;
	requireEvidence(!a.expired, "INCOMPATIBLE");
	if (a.processingState === "PROCESSING") return false;
	requireEvidence(
		a.processingState === "VALID" &&
			!!a.expirationDate &&
			Date.parse(a.expirationDate) > now(),
		"INCOMPATIBLE",
	);
	requireEvidence(a.usesNonExemptEncryption != null, "COMPLIANCE_REQUIRED");
	if (a.usesNonExemptEncryption) {
		const approved = z
			.object({
				data: z.object({
					type: z.literal("appEncryptionDeclarations"),
					attributes: z.object({
						appEncryptionDeclarationState: z.literal("APPROVED"),
					}),
				}),
			})
			.safeParse(await request("GET", `${path}/appEncryptionDeclaration`));
		requireEvidence(approved.success, "COMPLIANCE_REQUIRED");
	}
	return true;
}

async function verifyIpa(
	t: Upload,
	entry: Uint8Array | undefined,
	host: AppleBuildHost,
) {
	requireEvidence(
		!!entry &&
			entry.length <= 512 * 1024 * 1024 &&
			entry[0] === 80 &&
			entry[1] === 75 &&
			entry[2] === 3 &&
			entry[3] === 4,
		"INCOMPATIBLE",
	);
	const data = Buffer.from(entry);
	requireEvidence(sha256Digest(data) === t.digest, "INTEGRITY_MISMATCH");
	const proof = await host.verifyIpa(t, data);
	requireEvidence(
		proof?.level === "producer-verified" &&
			proof.digest === t.digest &&
			digest.safeParse(proof.evidenceDigest).success &&
			Number.isSafeInteger(proof.expiresAt) &&
			proof.expiresAt > host.now(),
		"UNTRUSTED_PUBLISHER",
	);
	const sign = proof.signing;
	requireEvidence(
		sign.digest === t.digest &&
			sign.evidenceDigest === t.signingEvidenceDigest &&
			Number.isSafeInteger(sign.expiresAt) &&
			sign.expiresAt > host.now() &&
			sign.teamId === t.teamId &&
			sign.bundleId === t.bundleId &&
			sign.platform === t.platform &&
			sign.build === t.build &&
			sign.marketingVersion === t.marketingVersion,
		"UNTRUSTED_PUBLISHER",
	);
	return { data, expiresAt: Math.min(sign.expiresAt, proof.expiresAt) };
}
async function lookupUpload(
	t: Upload,
	request: StoreRequest,
	entry: Uint8Array,
) {
	const query = new URLSearchParams({
		"filter[cfBundleVersion]": t.build,
		"filter[cfBundleShortVersionString]": t.marketingVersion,
		"filter[platform]": t.platform,
		include: "build,assetFile",
	});
	let found: z.infer<typeof testFlightUploads>["data"][number] | undefined;
	for await (const raw of pages(
		request,
		`/v1/apps/${t.appId}/buildUploads?${query}`,
	)) {
		const [record] = testFlightUploads.parse(raw).data;
		if (record) {
			requireEvidence(!found, "AMBIGUOUS");
			found = record;
		}
	}
	if (!found) return;
	const attrs = found.attributes;
	requireEvidence(
		attrs.cfBundleVersion === t.build &&
			attrs.cfBundleShortVersionString === t.marketingVersion &&
			attrs.state.state !== "FAILED",
		"INCOMPATIBLE",
	);
	const file = found.relationships?.assetFile?.data?.id;
	if (!file || attrs.state.state !== "COMPLETE")
		return { processing: true } as const;
	await verifyTestFlightFile(request, file, entry);
	return {
		processing: false,
		buildId: found.relationships?.build?.data?.id,
		receipt: hash([found.id, file, t.digest]),
	} as const;
}

async function operate(
	host: AppleBuildHost,
	t: AppleBuildTarget,
	action: "upload" | "assign",
	subject: string,
	observed: Digest | undefined,
	send: () => Promise<Digest>,
) {
	host.signal.throwIfAborted();
	const idempotencyKey = hash([
		"cd.testflight/v1",
		host.tenant,
		host.camp,
		t.issuerId,
		t.teamId,
		t.appId,
		t.bundleId,
		t.platform,
		t.marketingVersion,
		t.build,
		action,
		action === "assign" ? t.internalGroup : "",
	]);
	const requestDigest = hash([
		idempotencyKey,
		subject,
		t.credentialRef,
		t.mode === "upload" ? t.signingEvidenceDigest : "adopt",
		...(t.mode === "upload" ? [...t.uploadHosts].sort() : []),
	]);
	const result = await host.perform(
		{ action, idempotencyKey, requestDigest },
		{
			idempotent: false,
			async observe() {
				return observed
					? { status: "accepted", evidenceDigest: observed }
					: { status: "unknown" };
			},
			async send() {
				host.signal.throwIfAborted();
				return observed ?? (await send());
			},
		},
	);
	requireEvidence(
		result.ok && result.value.status !== "cancelled",
		"APPROVAL_REQUIRED",
	);
	return result.value.status;
}

async function reconcile(
	t: AppleBuildTarget,
	host: AppleBuildHost,
	connect: (token: string) => StoreRequest,
	ipa?: Uint8Array,
): Promise<AppleBuildObservation> {
	const scope = host.identity;
	requireEvidence(
		host.environment === "candidate" &&
			!!host.tenant &&
			!!host.camp &&
			scope.tenant === host.tenant &&
			scope.camp === host.camp &&
			scope.issuerId === t.issuerId &&
			scope.teamId === t.teamId &&
			scope.appId === t.appId &&
			scope.credentialRef === t.credentialRef,
		"WRONG_TARGET",
	);
	host.signal.throwIfAborted();
	const signed =
		t.mode === "upload" ? await verifyIpa(t, ipa, host) : undefined;
	const { token } = await host.credentials.resolve(
		t.credentialRef,
		`cd-realize:${host.camp}`,
	);
	requireEvidence(!!token && !/[\r\n]/u.test(token), "WRONG_TARGET");
	const request = connect(token);
	const app = z
		.object({
			data: z.object({
				id: z.literal(t.appId),
				type: z.literal("apps"),
				attributes: z.object({ bundleId: z.literal(t.bundleId) }),
			}),
		})
		.safeParse(await request("GET", `/v1/apps/${t.appId}`));
	requireEvidence(app.success, "WRONG_TARGET");
	const members = await groupPath(t, request);
	let build: string;
	let uploaded: Pick<
		Extract<AppleBuildObservation, { state: "available" }>,
		"uploadedDigest"
	> = {};
	if (t.mode === "upload") {
		requireEvidence(!!signed, "UNTRUSTED_PUBLISHER");
		const observed = await lookupUpload(t, request, signed.data);
		if (!observed && (await existingBuild(request, t))) return uncertain;
		if (!observed && !host.write)
			return { state: "pending", reason: "PROCESSING" };
		if (host.write) {
			const status = await operate(
				host,
				t,
				"upload",
				t.digest,
				observed?.receipt,
				async () => {
					requireEvidence(
						!observed &&
							signed.expiresAt > host.now() &&
							sha256Digest(signed.data) === t.digest,
						"INTEGRITY_MISMATCH",
					);
					const done = await sendTestFlight(
						{
							type: "testflight",
							build: t.build,
							appId: t.appId,
							internalGroup: t.internalGroup,
							credentialRef: t.credentialRef,
							uploadHosts: t.uploadHosts,
						},
						{
							app: {
								spec: { version: t.marketingVersion, entry: "app.ipa" },
								entry: signed.data,
							},
							signal: host.signal,
						},
						request,
						ociLatin1Transport(host.http),
					);
					return hash([done.uploadId, done.fileId, t.digest]);
				},
			);
			if (status !== "accepted") return uncertain;
		}
		if (!observed?.receipt) return { state: "pending", reason: "PROCESSING" };
		uploaded = { uploadedDigest: t.digest };
		if (!observed.buildId)
			return { state: "pending", reason: "PROCESSING", ...uploaded };
		build = observed.buildId;
	} else build = t.buildId;
	const lookup = await existingBuild(request, t);
	if (!lookup) return { state: "pending", reason: "PROCESSING", ...uploaded };
	requireEvidence(lookup === build, "WRONG_TARGET");
	const identity = { ...uploaded, providerRevision: build };
	if (!(await buildReady(request, t, build, host.now)))
		return { state: "pending", reason: "PROCESSING", ...identity };
	let assigned = false;
	for await (const raw of pages(request, `${members}?limit=200`)) {
		if (buildPage.parse(raw).data.some((row) => row.id === build))
			assigned = true;
	}
	if (host.write) {
		const receipt = hash([t.appId, t.internalGroup, build]);
		const status = await operate(
			host,
			t,
			"assign",
			build,
			assigned ? receipt : undefined,
			async () => {
				await request("POST", members, {
					data: [{ type: "builds", id: build }],
				});
				return receipt;
			},
		);
		if (status !== "accepted") return uncertain;
	}
	return assigned
		? { state: "available", ...identity }
		: { state: "pending", reason: "ASSIGNING", ...identity };
}
export async function reconcileTestFlight(
	input: AppleBuildTarget,
	host: AppleBuildHost,
	connect: (token: string) => StoreRequest,
	ipa?: Uint8Array,
): Promise<AppleBuildObservation> {
	try {
		const target = appleBuildTarget.safeParse(input);
		if (!target.success) return { state: "blocked", reason: "INCOMPATIBLE" };
		return await reconcile(target.data, host, connect, ipa);
	} catch (error) {
		if (error instanceof StoreThrottle) {
			const wait = error.retryAfter ?? "";
			const seconds = /^\d+$/u.test(wait)
				? Number(wait)
				: Math.ceil((Date.parse(wait) - host.now()) / 1000);
			return {
				state: "pending",
				reason: "THROTTLED",
				retryAfterSeconds:
					Number.isSafeInteger(seconds) && seconds > 5 ? seconds : 5,
			};
		}
		if (error instanceof Refusal)
			return { state: "blocked", reason: error.reason };
		if (error instanceof z.ZodError)
			return { state: "blocked", reason: "INCOMPLETE_EVIDENCE" };
		return uncertain;
	}
}
