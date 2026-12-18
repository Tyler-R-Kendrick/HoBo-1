import { isDeepStrictEqual } from "node:util";
import { freightIdentity } from "../freight/manifest.js";
import { refuse } from "../freight/reasons.js";
import {
	canonicalFileIndex,
	type NormalizedApplicationRelease,
} from "../ingest/release-normalization.js";
import type { CdContext, Digest, Outcome } from "../ports.js";
import type { SourceResolutionResult } from "../sources/resolution.js";
import { parseDigest, sha256Digest } from "./digest.js";
import {
	type OfflinePackageClosureDeps,
	type OfflinePackageClosureRequest,
	offlineInvalidation,
	readOfflinePackageClosure,
} from "./offline-closure.js";

export type ReleaseStoragePolicy = Readonly<{
	mode: "reference" | "cache" | "mirror";
	origin: Digest;
	digest: Digest;
	signerEvidence: readonly Digest[];
	copyAllowed: boolean;
	residency: string;
	dependencies: readonly OfflinePackageClosureRequest[];
	retention?: Readonly<{ proof: Digest; expiresAtMs: number }>;
}>;

export type ReleaseRetentionRequest = Readonly<{
	destination: string;
	normalized: NormalizedApplicationRelease;
	source: SourceResolutionResult;
}>;

export interface ReleaseRetentionDeps extends OfflinePackageClosureDeps {
	readonly tenant: string;
	readonly residency: string;
	authorize(
		scope: Readonly<{
			app: string;
			destination: string;
			releaseId: string;
			freightId: string;
			origin: Digest;
		}>,
		ctx: CdContext,
	): Promise<ReleaseStoragePolicy | undefined>;
	revalidate?(
		request: ReleaseRetentionRequest,
		ctx: CdContext,
	): Promise<Outcome<SourceResolutionResult>>;
}

export type ReleaseRetention = Readonly<{
	mode: ReleaseStoragePolicy["mode"];
	origin: Digest;
	digest: Digest;
	retention?: ReleaseStoragePolicy["retention"];
	offline: boolean;
	digests: readonly Digest[];
	closures: readonly Digest[];
}>;

function unavailable() {
	return refuse(
		"RECOVERY_UNAVAILABLE",
		"The retained release cannot be recovered.",
		"Verify immutable retention evidence or restore the complete verified closure.",
	);
}

function revoked() {
	return refuse(
		"REVOKED",
		"Release access or storage permission is unavailable.",
		"Recheck tenant, destination, residency and copy permissions.",
	);
}

function originalMatches(
	normalized: NormalizedApplicationRelease,
	digest: Digest,
) {
	const { manifest, archiveDigest, treeDigest } = normalized;
	const files = manifest.artifacts.filter((ref) =>
		ref.name.startsWith("files/"),
	);
	if (
		!files.length ||
		!manifest.artifacts.some((ref) => ref.name === "application.index")
	)
		return false;
	const index = files.map((ref) => ({
		path: ref.name.slice(6),
		size: Number(ref.sizeBytes),
		sha256: ref.digest,
	}));
	if (
		index.some(
			(item) =>
				!item.path ||
				!Number.isSafeInteger(item.size) ||
				item.size < 0 ||
				!parseDigest(item.sha256),
		) ||
		sha256Digest(canonicalFileIndex(index)) !== treeDigest
	)
		return false;
	if (archiveDigest !== undefined) return archiveDigest === digest;
	return (
		digest === treeDigest || (files.length === 1 && files[0]?.digest === digest)
	);
}

async function localClosure(
	deps: ReleaseRetentionDeps,
	request: ReleaseRetentionRequest,
	policy: ReleaseStoragePolicy,
	ctx: CdContext,
): Promise<Outcome<ReleaseRetention>> {
	const { source, normalized } = request;
	const { manifest, freightId } = normalized;
	const roots = [...new Set(manifest.artifacts.map((ref) => ref.digest))];
	const sizes = new Map(
		manifest.artifacts.map((ref) => [ref.digest, ref.sizeBytes]),
	);
	if (manifest.artifacts.some((ref) => sizes.get(ref.digest) !== ref.sizeBytes))
		return unavailable();
	const verified = {
		...deps,
		artifacts: {
			async get(key: Digest) {
				const bytes = await deps.artifacts.get(key);
				const size = sizes.get(key);
				return bytes && size !== undefined && BigInt(bytes.byteLength) !== size
					? undefined
					: bytes;
			},
		},
	};
	const application: OfflinePackageClosureRequest = {
		freightId,
		roots,
		subjects: roots.map((digest) => ({
			digest,
			kind: "bundle",
			dependencies: [],
		})),
	};
	const digests = new Set<Digest>();
	const evidence = new Set(source.evidence);
	const closures: Digest[] = [];
	for (const dependency of [application, ...policy.dependencies]) {
		ctx.signal?.throwIfAborted();
		const closure = await readOfflinePackageClosure(verified, dependency);
		if (!closure.ready) return unavailable();
		closures.push(closure.closureDigest);
		for (const entry of closure.entries) {
			digests.add(entry.digest);
			for (const digest of entry.provenanceDigests) evidence.add(digest);
		}
	}
	const digest = parseDigest(source.artifact.digest);
	if (!digest) return unavailable();
	if (
		normalized.archiveDigest !== undefined ||
		digest !== normalized.treeDigest
	)
		evidence.add(digest);
	for (const key of evidence) {
		if (digests.has(key)) continue;
		ctx.signal?.throwIfAborted();
		const bytes = await deps.artifacts.get(key);
		if (!bytes || sha256Digest(bytes) !== key) return unavailable();
		digests.add(key);
	}
	return {
		ok: true,
		value: {
			mode: policy.mode,
			origin: source.origin,
			digest,
			offline: policy.mode === "mirror",
			digests: [...digests].sort(),
			closures,
		},
	};
}

export async function verifyReleaseRetention(
	deps: ReleaseRetentionDeps,
	input: ReleaseRetentionRequest,
	ctx: CdContext,
): Promise<Outcome<ReleaseRetention>> {
	if (!ctx.tenant || ctx.tenant !== deps.tenant || !input.destination.trim())
		return revoked();
	try {
		ctx.signal?.throwIfAborted();
		const request = structuredClone(input);
		const { destination, normalized, source } = request;
		const { freightId, manifest, releaseId } = normalized;
		const app = manifest.bindle;
		const origin = parseDigest(source.origin);
		const digest = parseDigest(source.artifact.digest);
		if (
			!origin ||
			!digest ||
			!app ||
			freightIdentity(manifest).freightId !== freightId ||
			!originalMatches(normalized, digest) ||
			source.evidence.some((value) => !parseDigest(value))
		)
			return unavailable();
		const scope = { app, destination, releaseId, freightId, origin };
		const grant = await deps.authorize(scope, ctx);
		if (!grant || grant.origin !== origin || grant.digest !== digest)
			return revoked();
		const policy = structuredClone(grant);
		async function authorized() {
			ctx.signal?.throwIfAborted();
			const current = await deps.authorize(scope, ctx);
			return current !== undefined && isDeepStrictEqual(current, policy);
		}
		const record = await deps.freight.get(freightId);
		if (
			!record?.manifest ||
			freightIdentity(record.manifest).freightId !== freightId ||
			(await offlineInvalidation(deps, freightId, app))
		)
			return unavailable();
		if (policy.mode === "reference") {
			if (!(await authorized())) return revoked();
			const retention = policy.retention;
			if (
				!retention ||
				!parseDigest(retention.proof) ||
				!Number.isSafeInteger(retention.expiresAtMs) ||
				retention.expiresAtMs <= ctx.now()
			)
				return unavailable();
			return {
				ok: true,
				value: {
					mode: "reference",
					origin,
					digest,
					retention,
					offline: false,
					digests: [],
					closures: [],
				},
			};
		}
		if (
			(policy.mode !== "mirror" && policy.mode !== "cache") ||
			policy.copyAllowed !== true ||
			!deps.residency ||
			policy.residency !== deps.residency
		)
			return revoked();
		if (
			!policy.signerEvidence.length ||
			policy.signerEvidence.some((key) => !source.evidence.includes(key))
		)
			return refuse(
				"INSUFFICIENT_EVIDENCE",
				"Missing release signer evidence.",
				"Resolve the source with a verified publisher policy.",
			);
		let missing = false;
		const artifacts: ReleaseRetentionDeps["artifacts"] = {
			async get(key) {
				ctx.signal?.throwIfAborted();
				const bytes = await deps.artifacts.get(key);
				if (!bytes) missing = true;
				return bytes;
			},
		};
		let result = await localClosure(
			{ ...deps, artifacts },
			request,
			policy,
			ctx,
		);
		if (!result.ok && missing && policy.mode === "cache" && deps.revalidate) {
			if (!(await authorized())) return revoked();
			const fresh = await deps.revalidate(structuredClone(request), ctx);
			if (
				!fresh.ok ||
				fresh.value.origin !== origin ||
				fresh.value.artifact.digest !== digest ||
				!isDeepStrictEqual(
					[...fresh.value.evidence].sort(),
					[...source.evidence].sort(),
				)
			)
				return unavailable();
			result = await localClosure(deps, request, policy, ctx);
		}
		if (!result.ok) return result;
		if (!(await authorized())) return revoked();
		if (await offlineInvalidation(deps, freightId, app)) return unavailable();
		return result;
	} catch {
		return unavailable();
	}
}
