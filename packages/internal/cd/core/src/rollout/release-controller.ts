import type { DurableEventStore } from "@hobo/core";
import { parseDigest, sha256Digest } from "../artifacts/digest.js";
import type { ReleaseDispatch } from "../authz/release.js";
import { canonicalJson } from "../freight/canonical.js";
import {
	isJsonNumber,
	isJsonObject,
	jsonOf,
	stringAt,
} from "../freight/json.js";
import { refuse } from "../freight/reasons.js";
import type { CdContext, Digest, Outcome, ReconcilerLease } from "../ports.js";
import {
	type ReleaseCompatibilityEvidence,
	recheckReleaseCompatibility,
} from "../promotion/release-compatibility.js";
import {
	hasReviewedIdentity,
	type ReviewedPlan,
} from "../promotion/release-plan.js";
import {
	createReleaseOperations,
	type OperationProvider,
	type OperationRef,
	releaseOperationId,
} from "../reconcile/release-operations.js";
import {
	evaluateReleaseHealth,
	type ReleaseHealthObservation,
	type ReleaseHealthPolicy,
} from "../verification/release-health.js";

type Step = ReviewedPlan["assignments"][number];
export type ReleaseStepPolicy = Readonly<{
	required: boolean;
	independent: boolean;
	revision: string;
	source: string;
	health: ReleaseHealthPolicy;
	policyDigest: Digest;
}>;
export function releaseStepPolicyDigest(policy: ReleaseStepPolicy) {
	const encoded = jsonOf(policy);
	if (!encoded) throw new Error("Missing release policy");
	return sha256Digest(
		new TextEncoder().encode(`hobo.step.v1\n${canonicalJson(encoded)}`),
	);
}
export type ReleaseStepProvider = OperationProvider &
	Readonly<{
		reconcile?(
			operation: OperationRef,
			lease: ReconcilerLease,
			ctx: CdContext,
		): Promise<"pending" | "verified" | "breach" | "probe">;
	}>;

export interface ReleaseControllerPorts {
	readonly store: DurableEventStore;
	readonly tenant: string;
	dispatch(request: ReleaseDispatch, ctx: CdContext): Promise<boolean>;
	current(plan: ReviewedPlan, ctx: CdContext): Promise<boolean>;
	lease(step: Step, ctx: CdContext): Promise<ReconcilerLease>;
	holds(lease: ReconcilerLease, step: Step, ctx: CdContext): Promise<boolean>;
	inspect(
		step: Step,
		ctx: CdContext,
	): Promise<
		Readonly<{
			originReleaseId: string;
			windowOpen: boolean;
			reservedMinor: number;
			rollbackHeld: boolean;
			compatibility?: ReleaseCompatibilityEvidence;
		}>
	>;
	provider(step: Step): ReleaseStepProvider;
	observe(
		step: Step,
		ctx: CdContext,
	): Promise<readonly ReleaseHealthObservation[]>;
}
const reasons = [
	"READY",
	"PENDING",
	"HEALTH_BREACH",
	"DEPENDENCY",
	"POLICY",
	"UNKNOWN_OUTCOME",
	"PAUSED",
	"REVOKED",
] as const;
type StepStatus = (typeof reasons)[number];
type Result = Readonly<{
	stepId: string;
	targetId: Digest;
	status: StepStatus;
	required: boolean;
}>;
export type ReleaseProgress = Readonly<{
	version: number;
	state: "paused" | "partial" | "succeeded" | "blocked" | "pending";
	steps: readonly Result[];
}>;
const invalid = () =>
	refuse(
		"STALE_PLAN",
		"Release schedule or policy has changed",
		"Reinspect all approved steps",
	);
const denied = () =>
	refuse(
		"REVOKED",
		"Controller lost authority",
		"Review current authority before continuing",
	);
const changed = () =>
	refuse(
		"CONFLICT",
		"Release progress changed",
		"Read the current schedule before resuming",
	);
export const releaseRolloutStream = (
	plan: Pick<ReviewedPlan, "tenant" | "planDigest">,
) =>
	"cd-release-rollout-" +
	sha256Digest(
		new TextEncoder().encode(canonicalJson([plan.tenant, plan.planDigest])),
	);
function schedule(
	plan: ReviewedPlan,
	policies: ReadonlyMap<string, ReleaseStepPolicy>,
) {
	const seen = new Set<string>();
	const lanes = new Map<string, Step[]>();
	const ordered = [];
	const assignments = new Map(plan.assignments.map((s) => [s.stepId, s]));
	for (const id of plan.stepOrder) {
		const step = assignments.get(id);
		const policy = policies.get(id);
		if (
			!step ||
			!policy?.revision ||
			!policy.source ||
			!parseDigest(policy.policyDigest) ||
			step.policyVersion !== releaseStepPolicyDigest(policy) ||
			seen.has(id) ||
			step.dependencyIds.some((dep) => !seen.has(dep)) ||
			step.exposure.unit === "unknown"
		)
			return;
		if (policy.health.kind === "request-canary") {
			if (
				step.exposure.unit !== "requests" ||
				step.predecessorId !== policy.health.stableRevision
			)
				return;
			const lane = lanes.get(step.targetId) ?? [];
			const last = lane.at(-1);
			if (
				step.exposure.percent !== [5, 25, 100][lane.length] ||
				(last &&
					(!step.dependencyIds.includes(last.stepId) ||
						last.memberKey !== step.memberKey ||
						policies.get(last.stepId)?.revision !== policy.revision))
			)
				return;
			lane.push(step);
			lanes.set(step.targetId, lane);
		} else if (
			step.exposure.unit !== policy.health.unit ||
			step.exposure.percent !== 100
		)
			return;
		seen.add(id);
		ordered.push({ step, policy });
	}
	if (
		!ordered.length ||
		seen.size !== plan.assignments.length ||
		[...lanes.values()].some((lane) => lane.length !== 3)
	)
		return;
	return ordered;
}
type Checkpoint = {
	status: StepStatus;
	startedAt: number;
	originDrift: boolean;
};
export async function readReleaseRollout(
	store: Pick<DurableEventStore, "read">,
	plan: Pick<ReviewedPlan, "tenant" | "planDigest">,
) {
	const progress = new Map<string, Checkpoint>();
	let version = 0;
	let paused = false;
	for await (const event of store.read(releaseRolloutStream(plan))) {
		const { data } = event;
		if (
			event.tenant !== plan.tenant ||
			event.seq !== ++version ||
			event.v !== 1 ||
			!isJsonObject(data) ||
			data.planDigest !== plan.planDigest
		)
			throw new Error("Invalid rollout record");
		if (event.type === "release.ControlChanged") {
			if (data.paused !== true && data.paused !== false)
				throw new Error("Invalid rollout control");
			paused = data.paused;
			continue;
		}
		const id = stringAt(data, "stepId");
		const status = reasons.find((r) => r === data.status);
		const startedAt = data.startedAt;
		if (
			event.type !== "release.StepObserved" ||
			!id ||
			!status ||
			!Number.isSafeInteger(startedAt) ||
			!isJsonNumber(startedAt)
		)
			throw new Error("Invalid rollout step");
		progress.set(id, {
			status,
			startedAt,
			originDrift:
				data.originDrift === true ||
				(data.originDrift === undefined &&
					progress.get(id)?.originDrift === true),
		});
	}
	return { progress, version, paused };
}
export function createReleaseController(d: ReleaseControllerPorts) {
	const read = (plan: ReviewedPlan) => readReleaseRollout(d.store, plan);
	const authorized = (
		plan: ReviewedPlan,
		s: Step,
		action: ReleaseDispatch["action"],
		ctx: CdContext,
	) =>
		d.dispatch(
			{
				plan,
				stepId: s.stepId,
				targetId: s.targetId,
				operation: s.operation,
				costMinor: s.costMinor,
				action,
			},
			ctx,
		);
	async function control(
		plan: ReviewedPlan,
		paused: boolean,
		version: number,
		ctx: CdContext,
	): Promise<Outcome<number>> {
		if (
			ctx.tenant !== d.tenant ||
			plan.tenant !== ctx.tenant ||
			!plan.assignments.length
		)
			return denied();
		try {
			const reviewed = plan.planDigest;
			if (!hasReviewedIdentity(plan)) return invalid();
			const current = await read(plan);
			if (current.version !== version || current.paused === paused)
				return changed();
			for (const step of plan.assignments)
				if (!(await authorized(plan, step, paused ? "pause" : "retry", ctx)))
					return denied();
			if (plan.planDigest !== reviewed || !hasReviewedIdentity(plan))
				return invalid();
			await d.store.append(
				releaseRolloutStream(plan),
				[
					{
						type: "release.ControlChanged",
						data: { planDigest: plan.planDigest, paused },
					},
				],
				{ expectedSeq: version, tenant: d.tenant, actor: ctx.principal },
			);
			return { ok: true, value: version + 1 };
		} catch {
			return changed();
		}
	}
	async function advance(
		plan: ReviewedPlan,
		policies: ReadonlyMap<string, ReleaseStepPolicy>,
		ctx: CdContext,
	): Promise<Outcome<ReleaseProgress>> {
		if (ctx.tenant !== d.tenant || plan.tenant !== ctx.tenant) return denied();
		const reviewed = plan.planDigest;
		const intact = () =>
			plan.planDigest === reviewed && hasReviewedIdentity(plan);
		if (!intact()) return invalid();
		const order = schedule(plan, policies);
		if (
			!order ||
			plan.projectedMinor > plan.ceilingMinor ||
			plan.expiresAt <= ctx.now()
		)
			return invalid();
		try {
			const current = await read(plan);
			const results: Result[] = [];
			const done = new Set<string>();
			let stopped = false;
			const active = async () => {
				if (
					ctx.signal?.aborted ||
					ctx.now() >= plan.expiresAt ||
					!(await d.current(plan, ctx))
				)
					return false;
				const latest = await read(plan);
				return !latest.paused && latest.version === current.version && intact();
			};
			for (const { step, policy } of order) {
				const id = step.stepId;
				const prior = current.progress.get(id);
				let startedAt = prior?.startedAt ?? 0;
				let originDrift = prior?.originDrift ?? false;
				async function safe() {
					if (!(await active())) return false;
					const live = await d.inspect(step, ctx);
					if (live.originReleaseId)
						originDrift = live.originReleaseId !== plan.releaseId;
					return (
						live.originReleaseId === plan.releaseId &&
						live.rollbackHeld &&
						live.windowOpen &&
						Number.isSafeInteger(live.reservedMinor) &&
						live.reservedMinor >= step.costMinor &&
						live.reservedMinor <= plan.ceilingMinor &&
						recheckReleaseCompatibility(step, live.compatibility, ctx).ok
					);
				}
				async function execute(): Promise<StepStatus> {
					if (prior?.status === "HEALTH_BREACH") return prior.status;
					if (current.paused) return "PAUSED";
					if (
						(stopped && !policy.independent) ||
						step.dependencyIds.some((id) => !done.has(id))
					)
						return "DEPENDENCY";
					if (prior?.status === "READY" && !d.provider(step).reconcile)
						return prior.status;
					if (!(await safe()) || !intact()) return "POLICY";
					const lease = await d.lease(step, ctx);
					if (lease.campId !== step.target.campId) return "REVOKED";
					const request = {
						plan,
						stepId: id,
						action: step.operation,
						targetId: step.targetId,
						requestDigest: step.configDigest,
					};
					const operations = createReleaseOperations(d.store, {
						tenant: d.tenant,
						holds: async (l) =>
							(await d.holds(l, step, ctx)) &&
							intact() &&
							step.policyVersion === releaseStepPolicyDigest(policy),
						authorize: async () =>
							(await safe()) &&
							(await authorized(plan, step, "execute", ctx)) &&
							(await active()),
					});
					const idempotencyKey = releaseOperationId(request);
					const provider = d.provider(step);
					const effect = await operations.perform(
						{ ...request, idempotencyKey },
						lease,
						provider,
						ctx,
					);
					if (!effect.ok)
						return effect.reasons[0]?.code === "REVOKED"
							? "REVOKED"
							: "UNKNOWN_OUTCOME";
					if (effect.value.status !== "accepted") return "UNKNOWN_OUTCOME";
					if (!startedAt) startedAt = ctx.now();
					if (provider.reconcile) {
						if (policy.health.kind !== "probe" || !(await active()))
							return "REVOKED";
						const convergence = await provider.reconcile(
							{
								operationId: effect.value.operationId,
								requestDigest: effect.value.requestDigest,
								fence: lease.fence,
							},
							lease,
							ctx,
						);
						if (!(await active()) || !(await d.holds(lease, step, ctx)))
							return "REVOKED";
						if (convergence === "verified") return "READY";
						if (convergence === "breach") return "HEALTH_BREACH";
						if (convergence !== "probe") return "PENDING";
					}
					const verdict = evaluateReleaseHealth(
						{
							tenant: d.tenant,
							targetId: step.targetId,
							stepId: id,
							revision: policy.revision,
							source: policy.source,
							startedAt,
							policy: policy.health,
						},
						await d.observe(step, ctx),
						ctx,
					);
					return verdict.action === "advance"
						? "READY"
						: verdict.action === "halt"
							? "HEALTH_BREACH"
							: "PENDING";
				}
				const status = await execute();
				if (!intact()) return invalid();
				if (status === "READY") done.add(id);
				else if (policy.required) stopped = true;
				if (
					status !== "PAUSED" &&
					(status !== prior?.status ||
						startedAt !== prior.startedAt ||
						originDrift !== prior.originDrift)
				) {
					await d.store.append(
						releaseRolloutStream(plan),
						[
							{
								type: "release.StepObserved",
								data: {
									planDigest: plan.planDigest,
									stepId: id,
									status,
									startedAt,
									...(originDrift !== (prior?.originDrift ?? false)
										? { originDrift }
										: undefined),
								},
							},
						],
						{
							tenant: d.tenant,
							actor: ctx.principal,
							expectedSeq: current.version,
						},
					);
					current.version++;
				}
				results.push({
					stepId: id,
					targetId: step.targetId,
					status,
					required: policy.required,
				});
			}
			const state = current.paused
				? "paused"
				: done.size === order.length
					? "succeeded"
					: done.size
						? "partial"
						: results.some((r) => r.status === "PENDING")
							? "pending"
							: "blocked";
			return {
				ok: true,
				value: { state, version: current.version, steps: results },
			};
		} catch {
			return changed();
		}
	}
	return { advance, control };
}
