import { isDeepStrictEqual } from "node:util";
import type { Digest } from "../../ports.js";
import {
	planIdentity,
	type ReviewedPlan,
} from "../../promotion/release-plan.js";
import type { ReleaseStepPolicy } from "../../rollout/release-controller.js";
import type { ReleaseHealthObservation } from "../../verification/release-health.js";
import type { DeliveryGraphPolicy, DeliveryInput } from "./contracts.js";

function invalid(): never {
	throw new Error("Release assignments do not form a reviewable graph");
}

export function validateDeliveryGraph<Input extends DeliveryInput>(
	tenant: string,
	records: readonly Input[],
	policy?: DeliveryGraphPolicy<Input>,
) {
	if (records.length > 32) return invalid();
	const first = records[0] ?? invalid();
	const accepted = new Set<string>();
	const targets = new Map<Digest, Input[]>();
	const scoped = new Map<string, string>();
	const refs = new Map<string, string>();
	for (const r of records) {
		const { target, credentialRef, stepId } = r;
		if (
			tenant !== r.tenant ||
			target.app !== first.target.app ||
			r.releaseId !== first.releaseId ||
			r.generation !== first.generation ||
			r.expiresAt !== first.expiresAt ||
			r.ceilingMinor !== first.ceilingMinor ||
			r.currency !== first.currency ||
			!credentialRef ||
			!stepId ||
			!Number.isSafeInteger(r.quote.expiresAt) ||
			!Number.isSafeInteger(r.quote.reservedMinor) ||
			(r.history?.length ?? 0) > 512 ||
			accepted.has(stepId) ||
			r.dependsOn?.some((key) => !accepted.has(key)) ||
			(r.originHold && r.originHold !== r.releaseId)
		)
			return invalid();
		const id = planIdentity(target);
		const prior = targets.get(id) ?? [];
		if (!prior.length && r.stateVersion.startsWith("receipt/"))
			return invalid();
		if (prior.length || r.canaryPercent !== undefined) {
			if (prior.length >= 3 || r.canaryPercent !== [5, 25, 100][prior.length])
				return invalid();
			const last = prior.at(-1);

			if (!policy?.canary?.(r, last)) return invalid();
			if (
				last &&
				(!r.dependsOn?.includes(last.stepId) ||
					r.stateVersion !== `receipt/${last.stepId}` ||
					r.revision !== last.revision ||
					r.memberKey !== last.memberKey ||
					r.predecessorId !== last.predecessorId ||
					r.credentialRef !== last.credentialRef ||
					r.secretVersion !== last.secretVersion ||
					r.required === false ||
					last.required === false ||
					!isDeepStrictEqual(r.gate, last.gate))
			)
				return invalid();
		}
		const scope = policy?.scope?.(r);
		if (scope !== undefined) {
			if (scoped.has(scope) && scoped.get(scope) !== id) return invalid();
			scoped.set(scope, id);
		}
		if (refs.has(credentialRef) && refs.get(credentialRef) !== target.provider)
			return invalid();
		refs.set(credentialRef, target.provider);
		accepted.add(stepId);
		prior.push(r);
		targets.set(id, prior);
	}
	for (const lane of targets.values())
		if (lane[0]?.canaryPercent !== undefined && lane.length !== 3)
			return invalid();
	if (records.every((r) => r.required === false)) return invalid();
}
export function releaseHealthSamples(
	input: DeliveryInput,
	step: ReviewedPlan["assignments"][number],
	policy: ReleaseStepPolicy,
	operationId: Digest,
): ReleaseHealthObservation[] {
	const { health, source, revision } = policy;
	const samples: ReleaseHealthObservation[] = [];
	const current = input.observation;
	if (
		current &&
		(current.operationId !== operationId ||
			current.revision !== revision ||
			(current.state && current.state !== "available"))
	)
		return samples;
	for (const o of [
		...(input.history ?? []),
		...(input.observation ? [input.observation] : []),
	]) {
		if (
			o.operationId !== operationId ||
			o.revision !== revision ||
			(o.state && o.state !== "available")
		)
			continue;
		const { observedAt, windowStart, windowEnd, numerator, denominator } = o;
		samples.push({
			tenant: input.tenant,
			targetId: step.targetId,
			stepId: step.stepId,
			revision,
			source,
			unit: health.kind === "probe" ? health.unit : "requests",
			evidence: health.kind === "probe" ? health.evidence : "serving",
			observedAt,
			windowStart,
			windowEnd,
			numerator,
			denominator,
			...(o.baseline ? { baseline: o.baseline } : undefined),
		});
	}
	return samples;
}
