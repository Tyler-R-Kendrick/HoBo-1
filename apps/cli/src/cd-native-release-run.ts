import { create } from "@bufbuild/protobuf";
import {
	type CdContext,
	type Digest,
	type Outcome,
	ReasonRecordSchema,
	type ReconcilerLease,
} from "@hobo/cd-core";
import { parseDigest } from "@hobo/cd-core/artifacts";
import { planIdentity, type ReviewedPlan } from "@hobo/cd-core/promotion";
import {
	type OperationProvider,
	type OperationRef,
	releaseOperationId,
} from "@hobo/cd-core/reconcile";
import {
	createReleaseController,
	type ReleaseControllerPorts,
	type ReleaseProgress,
	type ReleaseStepPolicy,
} from "@hobo/cd-core/rollout";
import type {
	InstallationView,
	ReleaseHealthObservation,
} from "@hobo/cd-core/verification";

export type NativeStep = ReviewedPlan["assignments"][number];
export type NativeReason =
	| "WRONG_TARGET"
	| "UNSUPPORTED"
	| "STALE_PLAN"
	| "INCOMPATIBLE"
	| "INTEGRITY_MISMATCH"
	| "INSUFFICIENT_EVIDENCE"
	| "UNTRUSTED_PUBLISHER"
	| "APPROVAL_REQUIRED"
	| "UNKNOWN_OUTCOME"
	| "REVOKED"
	| "THROTTLED"
	| "RECOVERY_UNAVAILABLE";
export class NativeRefusal extends Error {
	constructor(readonly reason: NativeReason) {
		super(reason);
	}
}
export type NativeReadback = Readonly<{
	tenant: string;
	targetId: Digest;
	operationId: Digest;
	requestDigest: Digest;
	revision: string;
	observedAt: number;
	state: "available" | "pending" | "paused";
	evidenceDigest: Digest;
	health: readonly ReleaseHealthObservation[];
	installations?: InstallationView;
}>;
export type NativeSchedule = Readonly<{
	plan: ReviewedPlan;
	policies: ReadonlyMap<string, ReleaseStepPolicy>;
	hosted?: Pick<ReleaseControllerPorts, "provider" | "observe"> &
		Readonly<{ stepIds: readonly string[] }>;
}>;
export type NativeOperation = Readonly<{
	send(
		ref: OperationRef,
		lease: ReconcilerLease,
		ctx: CdContext,
	): Promise<Digest>;
	read(
		operationId: Digest,
		ctx: CdContext,
	): Promise<NativeReadback | undefined>;
}>;
export type NativeController = Omit<
	ReleaseControllerPorts,
	"provider" | "observe"
>;
export type NativeBinder = (
	step: NativeStep,
	plan: ReviewedPlan,
	ctx: CdContext,
) => Promise<NativeOperation>;
export type NativeProgress = ReleaseProgress &
	Readonly<{
		destinations: readonly Readonly<{
			stepId: string;
			operationId: Digest;
			state: NativeReadback["state"] | "unknown";
			reason?: NativeReason;
			installed: number | "unknown";
		}>[];
	}>;

function failure(reason: NativeReason) {
	return {
		ok: false,
		reasons: [
			create(ReasonRecordSchema, {
				code: reason,
				message: "Native release authority or identity is unavailable.",
				remediation:
					"Review the immutable plan and current destination authority.",
			}),
		],
	} as const;
}

function report(
	readback: NativeReadback,
	plan: ReviewedPlan,
	step: NativeStep,
	ctx: CdContext,
) {
	const view = readback.installations;
	const window = view?.window;
	const metric = view?.metrics.installed;
	if (
		view?.state !== "active" ||
		view.tenant !== ctx.tenant ||
		window?.app !== plan.app ||
		window.releaseId !== plan.releaseId ||
		window.stepId !== step.stepId ||
		window.memberKey !== step.memberKey ||
		window.targetId !== step.targetId ||
		window.revision !== readback.revision ||
		!metric ||
		metric.consent !== "granted" ||
		metric.metric !== "installed" ||
		metric.unit !== "devices" ||
		!Number.isSafeInteger(metric.contributors) ||
		metric.contributors < 10 ||
		!Number.isSafeInteger(metric.denominator) ||
		metric.denominator < metric.contributors ||
		metric.revision !== readback.revision ||
		!Number.isSafeInteger(metric.numerator) ||
		metric.numerator < 0 ||
		metric.denominator < metric.numerator ||
		!(Date.parse(metric.observedAt) <= ctx.now())
	)
		return "unknown";
	return metric.numerator;
}

export async function runNativeRelease(
	authority: NativeController,
	bind: NativeBinder,
	input: NativeSchedule,
	ctx: CdContext,
): Promise<Outcome<NativeProgress>> {
	const { plan, policies } = structuredClone({
		plan: input.plan,
		policies: input.policies,
	});
	const hosted = input.hosted;
	const hostedIds = new Set(hosted?.stepIds);
	if (
		hosted &&
		(hostedIds.size !== hosted.stepIds.length ||
			hosted.stepIds.some(
				(id) => !plan.assignments.some((s) => s.stepId === id),
			))
	)
		return failure("STALE_PLAN");
	const { planDigest, ...snapshot } = plan;
	if (
		plan.tenant !== ctx.tenant ||
		authority.tenant !== ctx.tenant ||
		ctx.signal?.aborted
	)
		return failure("REVOKED");
	if (planIdentity(snapshot) !== planDigest) return failure("STALE_PLAN");
	if (!(await authority.current(plan, ctx).catch(() => false)))
		return failure("REVOKED");
	const prepared = new Map<string, NativeOperation>();
	const leases = new Map<string, ReconcilerLease>();
	const conditions = new Map<string, NativeReason>();
	const reports = new Map<string, NativeReadback>();
	function key(step: NativeStep) {
		return releaseOperationId({
			plan,
			targetId: step.targetId,
			stepId: step.stepId,
			action: step.operation,
		});
	}
	function remember(step: NativeStep, e: Error) {
		conditions.set(
			step.stepId,
			e instanceof NativeRefusal ? e.reason : "UNKNOWN_OUTCOME",
		);
	}
	async function inspect(step: NativeStep) {
		const live = await authority.inspect(step, ctx);
		if (!live.windowOpen || hostedIds.has(step.stepId)) return live;
		if (!prepared.has(step.stepId)) {
			try {
				ctx.signal?.throwIfAborted();
				prepared.set(step.stepId, await bind(step, plan, ctx));
			} catch (error) {
				remember(
					step,
					error instanceof Error
						? error
						: new NativeRefusal("INSUFFICIENT_EVIDENCE"),
				);
				return { ...live, windowOpen: false };
			}
		}
		return live;
	}
	async function read(step: NativeStep) {
		const policy = policies.get(step.stepId);
		const operationId = key(step);
		try {
			ctx.signal?.throwIfAborted();
			const result = await prepared.get(step.stepId)?.read(operationId, ctx);
			if (!result) return;
			if (
				result.operationId !== operationId ||
				result.requestDigest !== step.configDigest ||
				result.tenant !== ctx.tenant ||
				result.targetId !== step.targetId ||
				result.revision !== policy?.revision ||
				!parseDigest(result.evidenceDigest) ||
				!Number.isSafeInteger(result.observedAt) ||
				result.observedAt > ctx.now() ||
				ctx.now() - result.observedAt > policy.health.maxAgeMs ||
				!["available", "pending", "paused"].includes(result.state)
			) {
				conditions.set(step.stepId, "INSUFFICIENT_EVIDENCE");
				return;
			}
			reports.set(step.stepId, result);
			return result;
		} catch (error) {
			remember(
				step,
				error instanceof Error ? error : new NativeRefusal("UNKNOWN_OUTCOME"),
			);
			return;
		}
	}
	function provider(step: NativeStep): OperationProvider {
		if (hosted && hostedIds.has(step.stepId)) return hosted.provider(step);
		return {
			idempotent: false,
			async observe() {
				const actual = await read(step);
				return actual
					? { status: "accepted", evidenceDigest: actual.evidenceDigest }
					: { status: "unknown" };
			},
			async send(ref) {
				const lease = leases.get(step.stepId);
				const adapter = prepared.get(step.stepId);
				if (
					!lease ||
					!adapter ||
					ref.fence !== lease.fence ||
					ref.requestDigest !== step.configDigest ||
					ref.operationId !== key(step) ||
					ctx.signal?.aborted
				)
					throw new NativeRefusal("REVOKED");
				try {
					return await adapter.send(ref, lease, ctx);
				} catch (error) {
					remember(
						step,
						error instanceof Error
							? error
							: new NativeRefusal("UNKNOWN_OUTCOME"),
					);
					throw new NativeRefusal("UNKNOWN_OUTCOME");
				}
			},
		};
	}
	const controller = createReleaseController({
		tenant: authority.tenant,
		store: authority.store,
		current: (p, c) => authority.current(p, c),
		dispatch: (request, c) => authority.dispatch(request, c),
		holds: (lease, step, c) => authority.holds(lease, step, c),
		async lease(step, c) {
			const lease = await authority.lease(step, c);
			leases.set(step.stepId, lease);
			return lease;
		},
		inspect,
		provider,
		async observe(step) {
			if (hosted && hostedIds.has(step.stepId))
				return hosted.observe(step, ctx);
			const actual = await read(step);
			return actual?.state === "available" ? actual.health : [];
		},
	});
	const progress = await controller.advance(plan, policies, ctx);
	if (!progress.ok) return progress;
	const destinations = plan.assignments
		.filter((s) => !hostedIds.has(s.stepId))
		.map((step) => {
			const result = reports.get(step.stepId);
			const reason = conditions.get(step.stepId);
			const prior = progress.value.steps.find(
				(item) => item.stepId === step.stepId,
			);
			const state: NativeReadback["state"] | "unknown" =
				result?.state ?? (prior?.status === "READY" ? "available" : "unknown");
			const installed: number | "unknown" = result
				? report(result, plan, step, ctx)
				: "unknown";
			return {
				stepId: step.stepId,
				operationId: key(step),
				state,
				installed,
				...(reason ? { reason } : undefined),
			};
		});
	return { ok: true, value: { ...progress.value, destinations } };
}
