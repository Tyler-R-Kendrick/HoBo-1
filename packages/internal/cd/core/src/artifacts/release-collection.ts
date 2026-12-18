import { refuse } from "../freight/reasons.js";
import { planRetention, type RetentionInput } from "../freight/retention.js";
import type { ArtifactStore, CdContext, Digest, Outcome } from "../ports.js";
import { parseDigest, sha256Digest } from "./digest.js";

export type ReleaseInventory = Readonly<{
	tenant: string;
	retention: RetentionInput;
	closures: ReadonlyMap<string, readonly Digest[]>;
	activeSets: readonly (readonly string[])[];
	rollbackHolds: readonly string[];
}>;

export type ReleaseCollection = Readonly<{
	retainedBytes: bigint;
	reclaimableBytes: bigint;
	deleted: readonly Digest[];
}>;

export interface ReleaseCollectorDeps {
	readonly tenant: string;
	readonly artifacts: Pick<ArtifactStore, "get" | "delete">;
	inventory(ctx: CdContext): Promise<ReleaseInventory>;
	withExclusiveInventory<T>(
		ctx: CdContext,
		use: (snapshot: ReleaseInventory) => Promise<T>,
	): Promise<T>;
}

function collectible(snapshot: ReleaseInventory, ctx: CdContext) {
	if (snapshot.tenant !== ctx.tenant) throw new Error("wrong inventory tenant");
	const { retention, closures, activeSets, rollbackHolds } = snapshot;
	const live = new Set([
		...activeSets.flat(),
		...rollbackHolds,
		...retention.pinned.map((pin) => pin.freightId),
		...retention.deployments.flatMap((camp) => camp.freightIds.slice(-1)),
	]);
	for (const id of live)
		if (!closures.get(id)?.length) throw new Error("missing active closure");
	for (const candidate of retention.candidates)
		if (!closures.get(candidate.freightId)?.length)
			throw new Error("missing retention candidate");
	const retire = new Set(
		planRetention({ ...retention, nowMs: ctx.now() }).retire,
	);
	const eligible = new Set<Digest>();
	const protectedDigests = new Set<Digest>();
	for (const [id, digests] of closures) {
		const target =
			retire.has(id) && !live.has(id) ? eligible : protectedDigests;
		for (const digest of digests) {
			if (!parseDigest(digest)) throw new Error("invalid inventory digest");
			target.add(digest);
		}
	}
	for (const digest of protectedDigests) eligible.delete(digest);
	return eligible;
}

export async function collectReleaseContent(
	deps: ReleaseCollectorDeps,
	ctx: CdContext,
): Promise<Outcome<ReleaseCollection>> {
	if (!ctx.tenant || ctx.tenant !== deps.tenant)
		return refuse(
			"REVOKED",
			"Artifact collection denied.",
			"Select the authenticated tenant inventory.",
		);
	try {
		ctx.signal?.throwIfAborted();
		const snapshot = await deps.inventory(ctx);
		const eligible = collectible(snapshot, ctx);
		const verified = new Set<Digest>();
		for (const digest of new Set([...snapshot.closures.values()].flat())) {
			ctx.signal?.throwIfAborted();
			const bytes = await deps.artifacts.get(digest);
			if (!bytes) continue;
			if (sha256Digest(bytes) !== digest) throw new Error("corrupt inventory");
			verified.add(digest);
		}
		const value = await deps.withExclusiveInventory(ctx, async (latest) => {
			const remaining = collectible(latest, ctx);
			const deleted: Digest[] = [];
			let retainedBytes = 0n,
				reclaimableBytes = 0n;
			for (const digest of new Set([...latest.closures.values()].flat())) {
				ctx.signal?.throwIfAborted();
				const bytes = await deps.artifacts.get(digest);
				if (!bytes) continue;
				if (sha256Digest(bytes) !== digest)
					throw new Error("changed inventory");
				const size = BigInt(bytes.byteLength);
				if (
					!verified.has(digest) ||
					!eligible.has(digest) ||
					!remaining.has(digest)
				) {
					retainedBytes += size;
					continue;
				}
				ctx.signal?.throwIfAborted();
				await deps.artifacts.delete(digest, "release retention expired", ctx);
				deleted.push(digest);
				reclaimableBytes += size;
			}
			return { retainedBytes, reclaimableBytes, deleted };
		});
		return { ok: true, value };
	} catch {
		return refuse(
			"RECOVERY_UNAVAILABLE",
			"Unable to safely collect release content.",
			"Refresh the complete tenant inventory and retry.",
		);
	}
}
