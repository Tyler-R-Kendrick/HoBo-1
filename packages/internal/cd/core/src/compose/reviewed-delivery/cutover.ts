import { isDeepStrictEqual } from "node:util";
import { parseDigest, sha256Digest } from "../../artifacts/digest.js";
import type { CdContext, Digest } from "../../ports.js";
import type { ReleaseActionIntent } from "../../service/release-actions.js";
import {
	createReleaseEnablement,
	type ReleaseCohort,
	type ReleaseGateDeps,
	type ReleaseMode,
} from "../release-enable.js";
import {
	createReleaseUpgradeProjector,
	type ReleaseUpgradeInput,
	selectReleaseReader,
	type UpgradeCheckpoint,
} from "../release-upgrade.js";

type Transition =
	| "dry-run"
	| "compare"
	| "shadow"
	| "enable"
	| "stop"
	| "drain"
	| "restore-reader"
	| "resume";
type Change = Readonly<{
	action: Transition;
	cohort: ReleaseCohort;
	version: number;
	comparison?: Digest;
	approval?: Digest;
}>;
type LegacyView = Pick<UpgradeCheckpoint, "camps" | "freight" | "holds">;
export type ReleaseComparison = Readonly<{
	tenant: string;
	targetId: Digest;
	revision: Digest;
	observed: Digest;
	legacy: LegacyView;
	priorCamps?: LegacyView["camps"];
	generation: number;
	approvals: Digest;
	retention: Digest;
	recovery: Digest;
	credentialsReady: boolean;
	allowed: boolean;
	drained: boolean;
	writers: readonly Readonly<{ version: number; drained: boolean }>[];
}>;
type Gate = ReturnType<typeof createReleaseEnablement>;
export type CutoverAuthority = Readonly<{
	administrator(change: Change, ctx: CdContext): Promise<boolean>;
	snapshot(
		cohort: ReleaseCohort,
		ctx: CdContext,
		projection: LegacyView,
	): Promise<ReleaseComparison>;
	resolve?: ReleaseUpgradeInput["resolve"];
	verifyNormalized?: ReleaseUpgradeInput["verifyNormalized"];
	changeAuthority: ReleaseGateDeps["changeAuthority"];
	worker(
		command: ReleaseActionIntent,
		ctx: CdContext,
	): Promise<
		| Readonly<{
				version: number;
				approvedAt: number;
				expiresAt: number;
				generation: number;
		  }>
		| undefined
	>;
}>;
type Store = ReleaseUpgradeInput["store"] & ReleaseGateDeps["store"];
const digest = (value: readonly (string | number)[]) =>
	sha256Digest(new TextEncoder().encode(JSON.stringify(value)));
const hold = () => ({ ok: false as const, reason: "RELEASE_HOLD" as const });
type TransitionMap = Record<
	Exclude<Transition, "compare" | "dry-run">,
	readonly [ReleaseMode[], ReleaseMode]
>;
const transitions = {
	shadow: [["off"], "shadow"],
	enable: [["shadow"], "enabled"],
	stop: [["shadow", "enabled"], "stopped"],
	drain: [["stopped"], "stopped"],
	"restore-reader": [["stopped"], "off"],
	resume: [["stopped"], "enabled"],
} satisfies TransitionMap;

export function createReleaseCutover(
	tenant: string,
	store: Store,
	authority: CutoverAuthority,
) {
	const gate: Gate = createReleaseEnablement({
		tenant,
		store,
		changeAuthority: async (change, ctx) =>
			authority.changeAuthority(change, ctx),
		grant: async () => undefined,
		migration: async () => {
			throw new Error("Worker approval required");
		},
	});
	const project = createReleaseUpgradeProjector(tenant, store);
	function valid(cohort: ReleaseCohort, ctx: CdContext) {
		return (
			!!tenant &&
			!ctx.signal?.aborted &&
			ctx.tenant === tenant &&
			cohort.tenant === tenant &&
			!!cohort.app &&
			!!cohort.capability &&
			!!parseDigest(cohort.targetId)
		);
	}
	async function compare(cohort: ReleaseCohort, ctx: CdContext) {
		const projected = await project({
			...(authority.resolve ? { resolve: authority.resolve } : undefined),
			...(authority.verifyNormalized
				? { verifyNormalized: authority.verifyNormalized }
				: undefined),
		});
		if (!projected.ok) return;
		const { camps, freight, holds } = projected.value;
		const live = structuredClone(
			await authority.snapshot(
				cohort,
				ctx,
				structuredClone({ camps, freight, holds }),
			),
		);
		if (
			live.tenant !== tenant ||
			live.targetId !== cohort.targetId ||
			!Number.isSafeInteger(live.generation) ||
			live.generation < 1 ||
			![
				live.revision,
				live.observed,
				live.approvals,
				live.retention,
				live.recovery,
			].every((v) => parseDigest(v))
		)
			return;
		const matches = isDeepStrictEqual({ camps, freight, holds }, live.legacy);
		const ready = selectReleaseReader(projected.value, {
			mode: "active",
			expectedDigest: projected.value.digest,
			writers: live.writers,
		});
		const active = live.writers.filter((w) => !w.drained);
		const drift = live.revision !== live.observed;
		const comparison = digest([
			tenant,
			cohort.app,
			cohort.capability,
			cohort.targetId,
			live.generation,
			live.approvals,
			live.retention,
			live.recovery,
			live.revision,
			live.observed,
			JSON.stringify([live.priorCamps ?? camps, freight, holds]),
		]);
		return {
			comparison,
			generation: live.generation,
			drift,
			matches,
			legacyUnbound: freight.filter((f) => f.status === "legacy-unbound")
				.length,
			canEnable:
				matches &&
				!drift &&
				live.allowed === true &&
				live.credentialsReady === true &&
				ready.ok &&
				ready.value.write &&
				active.length === 1 &&
				active[0]?.version === 2,
			drained: live.drained === true && active.length === 0,
		};
	}
	async function administer(input: Change, ctx: CdContext) {
		try {
			const change = structuredClone(input);
			const { action, cohort, approval, version } = change;
			if (!valid(cohort, ctx) || !(await authority.administrator(change, ctx)))
				return hold();
			const current = await gate.observe(cohort, ctx);
			if (current.version !== version) return hold();
			if (action === "dry-run" || action === "compare") {
				const review = await compare(cohort, ctx);
				return review
					? { ok: true as const, value: { ...current, ...review } }
					: hold();
			}
			if (
				!approval ||
				!parseDigest(approval) ||
				!Object.hasOwn(transitions, action)
			)
				return hold();
			const [from, mode] = transitions[action];
			if (!from.some((source) => source === current.mode)) return hold();
			const review = action === "stop" ? undefined : await compare(cohort, ctx);
			if (
				action !== "stop" &&
				(!review || review.comparison !== change.comparison || !review.matches)
			)
				return hold();
			if (mode === "enabled" && !review?.canEnable) return hold();
			if (
				(action === "drain" || action === "restore-reader") &&
				(!review?.drained || review.drift)
			)
				return hold();
			if (
				action === "restore-reader" &&
				current.comparison !== review?.comparison
			)
				return hold();
			if (ctx.signal?.aborted) return hold();
			return await gate.change(
				{
					cohort,
					expectedVersion: version,
					approval,
					mode,
					...(review ? { comparison: review.comparison } : undefined),
				},
				ctx,
			);
		} catch {
			return hold();
		}
	}
	async function admitted(command: ReleaseActionIntent, ctx: CdContext) {
		try {
			const { subject, request } = command;
			const capability = subject.operation;
			if (
				!capability ||
				subject.tenant !== ctx.tenant ||
				subject.app !== request.app
			)
				return false;
			const cohort = {
				tenant,
				app: subject.app,
				targetId: subject.targetId,
				capability,
			};
			if (!valid(cohort, ctx)) return false;
			const grant = await authority.worker(command, ctx);
			if (
				!grant ||
				![
					grant.version,
					grant.generation,
					grant.approvedAt,
					grant.expiresAt,
				].every(Number.isSafeInteger)
			)
				return false;
			const review = await compare(cohort, ctx);
			const state = await gate.observe(cohort, ctx);
			const now = ctx.now();
			if (
				!review ||
				ctx.signal?.aborted ||
				state.version !== grant.version ||
				grant.generation !== review.generation ||
				grant.expiresAt <= now ||
				grant.approvedAt > now ||
				grant.approvedAt < state.changedAt
			)
				return false;
			if (request.verb === "pause")
				return state.mode === "enabled" || state.mode === "stopped";
			if (request.verb === "recover" && state.mode === "stopped")
				return grant.approvedAt > state.changedAt && review.canEnable;
			return (
				state.mode === "enabled" &&
				review.canEnable &&
				review.comparison === state.comparison
			);
		} catch {
			return false;
		}
	}
	return { administer, admitted };
}
export type ReleaseCutover = ReturnType<typeof createReleaseCutover>;
