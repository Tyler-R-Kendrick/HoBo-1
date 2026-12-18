import { isDeepStrictEqual } from "node:util";
import { VerificationVerdict } from "../_generated/cd_pb.js";
import type { ReleaseExposureUnit } from "../placement/release-capability.js";
import type { CdContext } from "../ports.js";

export const REQUEST_CANARY_DEFAULTS = Object.freeze({
	kind: "request-canary",
	soakMs: 600000,
	maxGapMs: 90000,
	maxAgeMs: 90000,
	minSamples: 100,
	maxErrorBps: 100,
	maxRegressionBps: 50,
} as const);

type WindowPolicy = Readonly<{
	soakMs: number;
	maxGapMs: number;
	maxAgeMs: number;
	minSamples: number;
}>;

type ProbeEvidence = "serving" | "installed" | "available";
export type ReleaseHealthPolicy = WindowPolicy &
	(
		| Readonly<{
				kind: "request-canary";
				stableRevision: string;
				maxErrorBps: number;
				maxRegressionBps: number;
		  }>
		| Readonly<{
				kind: "probe";
				unit: Exclude<ReleaseExposureUnit, "unknown">;
				evidence: ProbeEvidence;
				minSuccessBps: number;
		  }>
	);

type RevisionScope = Readonly<{
	tenant: string;
	targetId: string;
	stepId: string;
	revision: string;
	source: string;
}>;

export type ReleaseHealthTarget = RevisionScope &
	Readonly<{
		startedAt: number;
		policy: ReleaseHealthPolicy;
	}>;

type SampleWindow = Readonly<{
	revision: string;
	windowStart: number;
	windowEnd: number;
	numerator: number;
	denominator: number;
}>;

export type ReleaseHealthObservation = RevisionScope &
	SampleWindow &
	Readonly<{
		observedAt: number;
		unit: ReleaseExposureUnit;
		evidence:
			| ProbeEvidence
			| "accepted"
			| "assigned"
			| "published"
			| "flag-changed";
		baseline?: SampleWindow;
	}>;

export type ReleaseHealthDecision = Readonly<{
	state: "unknown" | "stale" | "unhealthy" | "healthy";
	action: "hold" | "halt" | "advance";
	reason: "INSUFFICIENT_EVIDENCE" | "HEALTH_BREACH" | "HEALTHY";
	verdict: VerificationVerdict;
	healthyForMs: number;
	latest?: ReleaseHealthObservation;
}>;

function decision(
	state: ReleaseHealthDecision["state"],
	healthyForMs = 0,
	latest?: ReleaseHealthObservation,
): ReleaseHealthDecision {
	const evidence = latest ? { healthyForMs, latest } : { healthyForMs };
	if (state === "unhealthy")
		return {
			...evidence,
			state,
			action: "halt",
			reason: "HEALTH_BREACH",
			verdict: VerificationVerdict.FAIL,
		};
	if (state === "healthy")
		return {
			...evidence,
			state,
			action: "advance",
			reason: "HEALTHY",
			verdict: VerificationVerdict.PASS,
		};
	return {
		...evidence,
		state,
		action: "hold",
		reason: "INSUFFICIENT_EVIDENCE",
		verdict: VerificationVerdict.INCONCLUSIVE,
	};
}

function validBps(value: number) {
	return Number.isSafeInteger(value) && value >= 0 && value <= 10000;
}

function approvedTarget(
	target: ReleaseHealthTarget,
	ctx: CdContext,
	now: number,
) {
	const { policy, revision, tenant, targetId, stepId, source, startedAt } =
		target;
	if (
		!policy ||
		tenant !== ctx.tenant ||
		![revision, tenant, targetId, stepId, source].every((value) =>
			value?.trim(),
		)
	)
		return false;
	if (
		![
			now,
			startedAt,
			policy.soakMs,
			policy.maxGapMs,
			policy.maxAgeMs,
			policy.minSamples,
		].every(Number.isSafeInteger) ||
		startedAt < 0 ||
		startedAt > now ||
		policy.soakMs < 0 ||
		policy.maxGapMs <= 0 ||
		policy.maxAgeMs <= 0 ||
		policy.minSamples < 1
	)
		return false;
	if (policy.kind === "request-canary")
		return (
			policy.stableRevision?.trim() &&
			policy.stableRevision !== revision &&
			validBps(policy.maxErrorBps) &&
			validBps(policy.maxRegressionBps)
		);
	return (
		policy.kind === "probe" &&
		["devices", "assignments", "requests", "users"].includes(policy.unit) &&
		["installed", "serving", "available"].includes(policy.evidence) &&
		(policy.unit === "devices") === (policy.evidence === "installed") &&
		validBps(policy.minSuccessBps) &&
		policy.minSuccessBps > 0
	);
}

function counted(sample: SampleWindow, min: number) {
	return (
		Number.isSafeInteger(sample.numerator) &&
		Number.isSafeInteger(sample.denominator) &&
		sample.numerator >= 0 &&
		sample.denominator >= min &&
		sample.numerator <= sample.denominator
	);
}

function evaluateWindow(
	sample: ReleaseHealthObservation,
	target: ReleaseHealthTarget,
	now: number,
) {
	const p = target.policy;
	if (
		sample.revision !== target.revision ||
		!counted(sample, p.minSamples) ||
		![sample.windowStart, sample.windowEnd, sample.observedAt].every(
			Number.isSafeInteger,
		) ||
		sample.windowStart < target.startedAt ||
		sample.windowEnd <= sample.windowStart ||
		sample.windowEnd > sample.observedAt ||
		sample.observedAt > now ||
		sample.observedAt - sample.windowEnd > p.maxAgeMs
	)
		return "unknown";
	const numerator = BigInt(sample.numerator);
	const denominator = BigInt(sample.denominator);
	if (p.kind === "probe") {
		if (sample.evidence !== p.evidence || sample.unit !== p.unit)
			return "unknown";
		return numerator * 10000n >= BigInt(p.minSuccessBps) * denominator
			? "healthy"
			: "unhealthy";
	}
	const stable = sample.baseline;
	if (
		sample.evidence !== "serving" ||
		sample.unit !== "requests" ||
		!stable ||
		stable.revision !== p.stableRevision ||
		stable.windowStart !== sample.windowStart ||
		stable.windowEnd !== sample.windowEnd ||
		!counted(stable, p.minSamples)
	)
		return "unknown";
	const baselineSize = BigInt(stable.denominator);
	const difference =
		numerator * baselineSize - BigInt(stable.numerator) * denominator;
	return numerator * 10000n > BigInt(p.maxErrorBps) * denominator ||
		difference * 10000n >
			BigInt(p.maxRegressionBps) * denominator * baselineSize
		? "unhealthy"
		: "healthy";
}

export function evaluateReleaseHealth(
	target: ReleaseHealthTarget,
	observations: Iterable<ReleaseHealthObservation>,
	ctx: CdContext,
): ReleaseHealthDecision {
	const now = ctx.now();
	if (!approvedTarget(target, ctx, now)) return decision("unknown");
	const windows = new Map<number, ReleaseHealthObservation>();
	const conflicts = new Set<number>();
	let invalidTime = false;
	for (const sample of observations) {
		if (
			sample.tenant !== target.tenant ||
			sample.targetId !== target.targetId ||
			sample.stepId !== target.stepId ||
			sample.source !== target.source
		)
			continue;
		if (!Number.isSafeInteger(sample.windowEnd)) {
			invalidTime = true;
			continue;
		}
		const known = windows.get(sample.windowEnd);
		if (!known) windows.set(sample.windowEnd, sample);
		else if (!isDeepStrictEqual(known, sample)) {
			conflicts.add(sample.windowEnd);
			if (evaluateWindow(sample, target, now) === "unhealthy")
				windows.set(sample.windowEnd, sample);
		}
	}
	let start: number | undefined;
	let previous: ReleaseHealthObservation | undefined;
	for (const sample of [...windows.values()].sort(
		(a, b) => a.windowEnd - b.windowEnd,
	)) {
		const state = evaluateWindow(sample, target, now);
		const conflict = conflicts.has(sample.windowEnd);
		if (state === "unhealthy")
			return decision("unhealthy", 0, conflict ? undefined : sample);
		if (state === "unknown" || conflict) {
			start = undefined;
			previous = undefined;
			continue;
		}
		if (
			!previous ||
			sample.windowEnd - previous.windowEnd > target.policy.maxGapMs
		)
			start = sample.windowEnd;
		previous = sample;
	}
	if (invalidTime || !previous || start === undefined)
		return decision("unknown");
	if (now - previous.windowEnd > target.policy.maxAgeMs)
		return decision("stale", 0, previous);
	const healthyForMs = previous.windowEnd - start;
	return decision(
		healthyForMs >= target.policy.soakMs ? "healthy" : "unknown",
		healthyForMs,
		previous,
	);
}
