import { isDeepStrictEqual } from "node:util";
import { releaseId } from "../../freight/release.js";
import type { CdContext } from "../../ports.js";
import { evaluateReleaseCompatibility } from "../../promotion/release-compatibility.js";
import {
	inspectReleasePlan,
	planIdentity,
	type ReleasePlanInput,
	type ReviewedPlan,
} from "../../promotion/release-plan.js";
import { releaseOperationId } from "../../reconcile/release-operations.js";
import {
	type ReleaseStepPolicy,
	releaseStepPolicyDigest,
} from "../../rollout/release-controller.js";
import type { ReleaseActionIntent } from "../../service/release-actions.js";
import { REQUEST_CANARY_DEFAULTS } from "../../verification/release-health.js";
import type {
	DeliveryDestination,
	DeliveryHost,
	DeliveryInput,
	DeliveryNode,
	DeliveryReview,
	DeliveryYard,
	ReviewedDeliveryPorts,
} from "./contracts.js";
import { releaseHealthSamples } from "./graph.js";
import { hostedRecovery } from "./hosted-recovery.js";
import { digest, unavailable } from "./journal.js";

function inspectStep<
	Input extends DeliveryInput,
	Destination extends DeliveryDestination,
>(
	provider: Destination,
	record: NonNullable<
		Awaited<ReturnType<DeliveryHost["cd"]["releases"]["get"]>>
	>,
	input: Input,
	ctx: CdContext,
) {
	const {
		tenant,
		target,
		memberKey,
		stepId,
		predecessorId,
		stateVersion,
		observedAt,
		expiresAt,
		dependencies,
		costMinor,
		approvalScope,
		mediaType,
		os,
		arch,
	} = input;
	if (
		tenant !== ctx.tenant ||
		ctx.signal?.aborted ||
		ctx.now() >= expiresAt ||
		observedAt > ctx.now()
	)
		return unavailable();

	const member = record?.release?.members.find((m) => m.key === memberKey);
	const binding = record?.bindings.find((m) => m.key === memberKey);
	if (
		!record?.release ||
		!member ||
		record.withdrawal ||
		record.release.app !== target.app ||
		releaseId(record.release) !== input.releaseId ||
		!binding?.evidenceRefs.includes(input.sourceEvidence)
	)
		return unavailable();
	if (
		[provider.hosted, provider.native, provider.yard].filter(Boolean).length !==
		1
	)
		return unavailable();
	const { configDigest, operation, type, subject } = provider;
	if (
		member.type !== type ||
		member.subject.case !== subject ||
		(member.subject.case === "revision" &&
			member.subject.value.id !== input.revision)
	)
		return unavailable();
	const compatibility = {
		tenant,
		target,
		stepId,
		predecessorId,
		stateVersion,
		dependencies,
		observedAt,
		expiresAt,
	};
	const scope = {
		target,
		stepId,
		predecessorId,
		stateVersion,
		dependencyIds: input.dependsOn ?? [],
	};
	const checked = evaluateReleaseCompatibility(scope, compatibility, ctx);
	if (!checked.ok) return unavailable();
	const unit =
		provider.native || provider.assignmentPolicy
			? ("assignments" as const)
			: ("requests" as const);
	const policyDigest = input.originHold
		? planIdentity([input.policyDigest, input.originHold])
		: digest(input.policyDigest);
	const policy: ReleaseStepPolicy = {
		required: input.required ?? true,
		independent: input.independent ?? false,
		revision: input.revision,
		source: input.healthSource,

		policyDigest: provider.assignmentPolicy
			? planIdentity([policyDigest, ...provider.assignmentPolicy])
			: policyDigest,
		health: input.canaryPercent
			? { ...REQUEST_CANARY_DEFAULTS, stableRevision: predecessorId }
			: {
					kind: "probe",
					unit,
					evidence:
						provider.native || operation === "stage" ? "available" : "serving",
					minSuccessBps: 10000,
					soakMs: 60000,
					maxAgeMs: 90000,
					maxGapMs: 90000,
					minSamples: 3,
				},
	};
	const action = {
		operation,
		mediaType,
		runtime: input.runtime,
		approvalScope,
		recovery: provider.native ? ("halt" as const) : ("restore" as const),
		assurance:
			subject === "revision"
				? ("provider-revision" as const)
				: ("identical-bytes" as const),
	};
	const assignment = {
		...scope,
		...action,
		memberKey,
		costMinor,
		configDigest,
		secretVersionDigests: [digest(input.secretVersion)],
		evidenceDigests: [digest(input.sourceEvidence)],
		policyVersion: releaseStepPolicyDigest(policy),
		compatibilityDigest: checked.value.compatibilityDigest,
		exposure: { unit, percent: input.canaryPercent ?? 100 },
		probe: {
			tenant,
			target,
			revision: input.capabilityRevision,
			observedAt,
			expiresAt,
			actions: [
				{
					...action,
					type,
					subject,
					os,
					arch,
					unit,
					percentages: [input.canaryPercent ?? 100],
				},
			],
		},
	};
	return { assignment, input, provider, policy, compatibility };
}

export async function review<
	Input extends DeliveryInput,
	Destination extends DeliveryDestination,
	Yard extends DeliveryYard,
>(
	options: ReviewedDeliveryPorts<Input, Destination, Yard>,
	runtime: DeliveryHost,
	inputs: readonly Input[],
	ctx: CdContext,
): Promise<DeliveryReview<Input, Destination, Yard>> {
	const first = inputs[0] ?? unavailable();
	const {
		releaseId: id,
		generation,
		expiresAt,
		currency,
		ceilingMinor,
	} = first;
	const ledger = runtime.cd.releases;
	const record = await ledger.get(id, ctx);
	if (
		!record?.release ||
		record.withdrawal ||
		!(await ledger.isEligible(id, ctx))
	)
		return unavailable();
	const steps = [];
	for (const input of inputs) {
		const step = inspectStep(options.destination(input), record, input, ctx);
		const yard = step.provider.yard
			? await (options.yard ?? unavailable()).review(input, ctx)
			: undefined;
		if (
			yard &&
			(yard.campId !== input.target.campId ||
				!yard.freightId ||
				yard.freightId !==
					record.bindings.find((binding) => binding.key === input.memberKey)
						?.freightId ||
				(yard.base && yard.base.campId !== yard.campId) ||
				(yard.base?.setId ?? "none") !== input.predecessorId ||
				(step.provider.operation === "restore") !== !!yard.restore ||
				input.required === false)
		)
			return unavailable();
		if (
			step.provider.hostedRestore &&
			(!step.provider.hosted || step.provider.operation !== "restore")
		)
			return unavailable();
		if (step.provider.operation === "restore" && !yard) {
			if (inputs.length !== 1) return unavailable();
			step.assignment.evidenceDigests.push(
				...(await hostedRecovery(
					runtime,
					input,
					step.provider,
					options.hostedReceipt,
					ctx,
				)),
			);
		}
		if (yard) step.assignment.configDigest = yard.configDigest;
		steps.push({ ...step, yard });
	}

	if (
		steps.some((s) => s.yard?.restore) &&
		!steps.every((s) => s.yard?.restore)
	)
		return unavailable();
	const inspect: ReleasePlanInput = {
		release: record.release,
		generation,
		expiresAt,
		currency,
		ceilingMinor,
		stepOrder: steps.map((s) => s.input.stepId),
		assignments: steps.map((s) => s.assignment),
	};
	const result = inspectReleasePlan(inspect, ctx);
	if (!result.ok) return unavailable();
	const plan = result.value;
	const nodes = [];
	for (const { input, provider, policy, compatibility, yard } of steps) {
		const step =
			plan.assignments.find((item) => item.stepId === input.stepId) ??
			unavailable();

		options.validate(input, provider, step);
		const { stepId, operation, targetId, costMinor } = step;
		const reference = { plan, stepId, operation, targetId, costMinor };
		const operationId = releaseOperationId({ ...reference, action: operation });
		const key = steps.length === 1 ? plan.planDigest : operationId;
		const applied =
			yard && (await (options.yard ?? unavailable()).head(yard, key, ctx));
		nodes.push({
			input,
			step,
			reference,
			provider,
			policy,
			compatibility,
			operationId,
			key,
			yard,
			applied,
		});
	}
	const primary = nodes[0] ?? unavailable();
	return { ...primary, nodes, plan, inspect };
}

export type Review = DeliveryReview;
type NodeReview = DeliveryNode;
export type Current = (ctx: CdContext) => Promise<Review>;
export function select<
	I extends DeliveryInput,
	D extends DeliveryDestination,
	Y extends DeliveryYard,
>(r: DeliveryReview<I, D, Y>, stepId: string): DeliveryReview<I, D, Y> {
	const node = r.nodes.find((n) => n.step.stepId === stepId) ?? unavailable();
	return { ...r, ...node };
}
export function scoped(
	command: ReleaseActionIntent,
	node: NodeReview,
): ReleaseActionIntent {
	const { stepId, targetId, operation } = node.step;
	return {
		...command,
		subject: { ...command.subject, stepId, targetId, operation },
	};
}
export function priced(r: Review, ctx: CdContext) {
	let reserved = 0;
	for (const { input, step } of r.nodes) {
		const { quote } = input;
		if (
			ctx.now() >= quote.expiresAt ||
			quote.currency !== r.plan.currency ||
			quote.costMinor !== step.costMinor ||
			quote.reservedMinor < quote.costMinor
		)
			return false;
		reserved += quote.reservedMinor;
	}
	return (
		Number.isSafeInteger(reserved) &&
		reserved <= r.plan.ceilingMinor &&
		(r.nodes.length > 1 || (r.input.windowOpen && r.input.rollbackHeld))
	);
}

export function same<T extends Review>(r: T, plan: ReviewedPlan) {
	if (!isDeepStrictEqual(r.plan, plan)) return unavailable();
	return r;
}
export function report(r: NodeReview) {
	return releaseHealthSamples(r.input, r.step, r.policy, r.operationId);
}
