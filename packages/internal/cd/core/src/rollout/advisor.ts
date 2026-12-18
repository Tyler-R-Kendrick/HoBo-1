import { createHash } from "node:crypto";
import { ReconcileStatus } from "../_generated/cd_pb.js";
import type {
	CampId,
	CdContext,
	DesiredStateReader,
	PromotionService,
	SetId,
} from "../ports.js";
import type { createReleaseMonitor } from "../telemetry/observations.js";
import { HOBO_ATTR, RELEASE_RESOURCE as R } from "../telemetry/semconv.js";

type Binding = Readonly<{
	tenant: string;
	environment: string;
	project: string;
	service: string;
	campId: CampId;
	current: SetId;
	predecessor: SetId;
	policyDigest: string;
	limit: number;
	minTraffic: number;
	desired: Pick<DesiredStateReader, "current" | "get" | "status">;
	monitor: Pick<ReturnType<typeof createReleaseMonitor>, "compare">;
	checks: (ctx: CdContext) => Promise<
		Readonly<{
			ci: boolean;
			provenance: boolean;
			reversalTested: boolean;
			dataCompatible: boolean;
			capacity: boolean;
			window: boolean;
			posture: boolean;
			budget: boolean;
		}>
	>;
}>;

export function createDeliveryAdvisor(binding: Binding) {
	const {
		tenant,
		environment,
		project,
		service,
		campId,
		current,
		predecessor,
		policyDigest,
		limit,
		minTraffic,
		desired,
		monitor,
		checks,
	} = binding;
	if (
		!current ||
		!predecessor ||
		current === predecessor ||
		!/^sha256:[a-f0-9]{64}$/.test(policyDigest) ||
		!Number.isFinite(limit) ||
		limit <= 0 ||
		limit >= 1 ||
		!Number.isSafeInteger(minTraffic) ||
		minTraffic <= 0
	)
		throw new RangeError("Invalid delivery scope");
	return async function advise(ctx: CdContext) {
		if (ctx.tenant !== tenant || ctx.signal?.aborted)
			return { action: "hold", reason: "scope" } as const;
		try {
			const [target, prior, status, gate] = await Promise.all([
				desired.current(campId),
				desired.get(predecessor),
				desired.status(campId),
				checks(ctx),
			]);
			if (
				!target ||
				!prior ||
				!status ||
				target.setId !== current ||
				prior.setId !== predecessor ||
				target.predecessorSetId !== predecessor ||
				target.campId !== campId ||
				prior.campId !== campId ||
				target.environment !== environment ||
				prior.environment !== environment ||
				target.tenant !== tenant ||
				prior.tenant !== tenant ||
				status.campId !== campId ||
				status.setId !== current ||
				status.status !== ReconcileStatus.CONVERGED ||
				!target.gateDecisionId ||
				!prior.gateDecisionId ||
				!/^sha256:[a-f0-9]{64}$/.test(target.resolvedSetDigest) ||
				!/^sha256:[a-f0-9]{64}$/.test(prior.resolvedSetDigest) ||
				!status.fenceToken ||
				!gate.ci ||
				!gate.provenance ||
				!gate.reversalTested ||
				!gate.dataCompatible ||
				!gate.capacity ||
				!gate.window ||
				!gate.posture ||
				!gate.budget ||
				ctx.signal?.aborted
			)
				return { action: "hold", reason: "gate" } as const;
			const now = ctx.now();
			const observed = Date.parse(status.observedAt);
			const result = monitor.compare({ tenant, now: () => now });
			if (
				!Number.isSafeInteger(now) ||
				!Number.isFinite(observed) ||
				observed > now ||
				now - observed >= 60000 ||
				result.status !== "observed" ||
				result.name !== "hobo.application.errors" ||
				result.unit !== "1" ||
				result.toMs > now ||
				now - result.toMs >= 60000 ||
				result.fromMs !== result.toMs - 300000 ||
				result.pairs.length !== 5 ||
				result.pairs.some(
					(pair, i) =>
						pair.atMs !== result.fromMs + 60000 * (i + 1) ||
						!Number.isSafeInteger(pair.candidateTraffic) ||
						!Number.isSafeInteger(pair.baselineTraffic) ||
						![pair.baseline, pair.candidate].every(
							(rate) => Number.isFinite(rate) && rate >= 0 && rate <= 1,
						) ||
						pair.candidateTraffic < minTraffic ||
						pair.baselineTraffic < minTraffic,
				)
			)
				return { action: "hold", reason: "coverage" } as const;
			const { candidate, baseline, pairs } = result;
			const promotionId = candidate[HOBO_ATTR.promotionId];
			if (
				!promotionId ||
				[candidate, baseline].some(
					(identity) =>
						identity[R.tenant] !== tenant ||
						identity[R.project] !== project ||
						identity[R.service] !== service ||
						identity[R.environment] !== environment ||
						identity[HOBO_ATTR.campId] !== campId,
				) ||
				candidate[R.digest] !== target.freightId ||
				baseline[R.digest] !== prior.freightId ||
				candidate[R.digest] === baseline[R.digest]
			)
				return { action: "hold", reason: "attribution" } as const;
			const action = pairs.every(
				(pair) => pair.baseline <= limit && pair.candidate <= limit,
			)
				? "promote"
				: pairs.every(
							(pair) => pair.baseline <= limit && pair.candidate > limit,
						)
					? "reverse"
					: "investigate";
			const expiresAtMs = Math.min(observed, result.toMs) + 60000;
			const evidence = createHash("sha256")
				.update(
					JSON.stringify([
						tenant,
						campId,
						current,
						predecessor,
						policyDigest,
						target.gateDecisionId,
						prior.gateDecisionId,
						target.resolvedSetDigest,
						prior.resolvedSetDigest,
						status.fenceToken,
						observed,
						action,
						limit,
						minTraffic,
						result,
					]),
				)
				.digest("hex");
			return {
				action,
				tenant,
				environment,
				promotionId,
				evidence,
				expiresAtMs,
				candidateDigest: target.freightId,
				baselineDigest: prior.freightId,
				observations: pairs.map(
					({ candidate, baseline, candidateTraffic, baselineTraffic }) => ({
						candidate,
						baseline,
						candidateTraffic,
						baselineTraffic,
					}),
				),
				limit,
				campId,
				current,
				predecessor,
				policyDigest,
			} as const;
		} catch {
			return { action: "hold", reason: "unavailable" } as const;
		}
	};
}

type Advice = Awaited<ReturnType<ReturnType<typeof createDeliveryAdvisor>>>;
type Proposal = Extract<Advice, { evidence: string }>;

export function createSupervisedReversal(
	advise: ReturnType<typeof createDeliveryAdvisor>,
	promotions: Pick<PromotionService, "rollback">,
	authorizeAndLease: (
		proposal: Proposal,
		ctx: CdContext,
		apply: (
			approval: Readonly<{
				approvedBy: string;
				expiresAtMs: number;
				evidence: string;
			}>,
		) => ReturnType<PromotionService["rollback"]>,
	) => Promise<Awaited<ReturnType<PromotionService["rollback"]>> | undefined>,
) {
	return async function reverse(evidence: string, ctx: CdContext) {
		const proposal = await advise(ctx);
		if (proposal.action !== "reverse" || proposal.evidence !== evidence)
			return undefined;
		return authorizeAndLease(proposal, ctx, async (approval) => {
			const latest = await advise(ctx);
			if (
				!approval.approvedBy ||
				approval.approvedBy === ctx.principal.id ||
				approval.evidence !== evidence ||
				!Number.isSafeInteger(approval.expiresAtMs) ||
				ctx.now() >= approval.expiresAtMs ||
				latest.action !== "reverse" ||
				latest.evidence !== evidence ||
				ctx.now() >= latest.expiresAtMs ||
				ctx.signal?.aborted
			)
				throw new Error("Reversal evidence changed");
			return promotions.rollback(
				{
					campId: latest.campId,
					toSetId: latest.predecessor,
					expectedCurrentSetId: latest.current,
					idempotencyKey: evidence,
					reason: "Supervised release regression",
				},
				ctx,
			);
		});
	};
}
