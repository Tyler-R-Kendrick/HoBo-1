import { createHash } from "node:crypto";
import {
	type RolloutPlanRecord,
	RolloutStrategy,
} from "../_generated/cd_pb.js";
import type {
	CampId,
	CdContext,
	RolloutId,
	RolloutSnapshot,
	SetId,
} from "../ports.js";
import type { createDeliveryAdvisor } from "./advisor.js";

type Advice = Awaited<ReturnType<ReturnType<typeof createDeliveryAdvisor>>>;
type Measurement = Readonly<{
	tenant: string;
	campId: CampId;
	rolloutId: RolloutId;
	source: string;
	atMs: number;
	candidatePercent: number;
	requests: number;
}>;
type Grant = Readonly<{
	mode: "manual" | "preauthorized";
	owner: string;
	scope: string;
	issuedAtMs: number;
	expiresAtMs: number;
}>;
type Binding = Readonly<{
	tenant: string;
	environment: string;
	campId: CampId;
	rolloutId: RolloutId;
	current: SetId;
	predecessor: SetId;
	agent: string;
	operator: string;
	observer: string;
	policyDigest: string;
	manualOnly: boolean;
}>;
type Trial = Readonly<{
	incident: string;
	advice: Advice;
	plan: RolloutPlanRecord;
	snapshot: RolloutSnapshot;
	measurement: Measurement;
	windowUntilMs: number;
	reversalTested: boolean;
	grant?: Grant;
}>;

const duration = 120000;
const cooldown = 900000;
const digest = /^[0-9a-f]{64}$/;
function hash(parts: readonly (string | number | boolean)[]) {
	return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

export function createCanaryRehearsal(binding: Binding) {
	const {
		tenant,
		environment,
		campId,
		rolloutId,
		current,
		predecessor,
		agent,
		operator,
		observer,
		policyDigest,
		manualOnly,
	} = binding;
	if (
		!tenant ||
		!campId ||
		!rolloutId ||
		!agent ||
		!operator ||
		!observer ||
		!current ||
		!predecessor ||
		current === predecessor ||
		new Set([agent, operator, observer]).size !== 3 ||
		!/^sha256:[a-f0-9]{64}$/.test(policyDigest)
	)
		throw new RangeError("Invalid rehearsal binding");
	const attempts = new Set<string>();
	let next = 0;
	let halted = false;
	let restoring: number | undefined;
	let pending:
		| Readonly<{ receipt: string; issued: number; deadline: number }>
		| undefined;
	function observed(sample: Measurement, percent: number, now: number) {
		return (
			sample.tenant === tenant &&
			sample.campId === campId &&
			sample.rolloutId === rolloutId &&
			sample.source === observer &&
			Number.isSafeInteger(sample.atMs) &&
			sample.atMs >= 0 &&
			sample.atMs <= now &&
			now - sample.atMs < 30000 &&
			sample.candidatePercent === percent &&
			Number.isSafeInteger(sample.requests) &&
			sample.requests >= 100
		);
	}
	function trial(input: Trial, ctx: CdContext) {
		const now = ctx.now();
		const {
			advice,
			plan,
			snapshot,
			measurement,
			windowUntilMs,
			incident,
			grant,
		} = input;
		if (
			environment !== "staging" ||
			ctx.tenant !== tenant ||
			ctx.principal.kind !== "agent" ||
			ctx.principal.id !== agent ||
			ctx.signal?.aborted ||
			halted ||
			pending ||
			!Number.isSafeInteger(now) ||
			now < next ||
			!digest.test(incident) ||
			attempts.has(incident) ||
			attempts.size >= 32
		)
			return { decision: "denied" } as const;
		if (
			plan.rolloutId !== rolloutId ||
			plan.strategy !== RolloutStrategy.CANARY ||
			plan.targetCampIds.length !== 1 ||
			plan.targetCampIds[0] !== campId ||
			plan.stagePercents[0] !== 5 ||
			snapshot.rolloutId !== rolloutId ||
			snapshot.status !== "running" ||
			snapshot.percent !== 5 ||
			snapshot.stageIndex !== 0 ||
			!observed(measurement, 5, now) ||
			!input.reversalTested ||
			!Number.isSafeInteger(windowUntilMs) ||
			windowUntilMs < now + duration ||
			advice.action !== "reverse" ||
			advice.tenant !== tenant ||
			advice.environment !== environment ||
			advice.promotionId !== plan.promotionId ||
			advice.campId !== campId ||
			advice.current !== current ||
			advice.predecessor !== predecessor ||
			!digest.test(advice.evidence) ||
			advice.policyDigest !== policyDigest ||
			!Number.isSafeInteger(advice.expiresAtMs) ||
			advice.expiresAtMs <= now ||
			advice.expiresAtMs > now + 60000
		)
			return { decision: "hold" } as const;
		const ceiling = hash([
			"traffic-reduction",
			tenant,
			environment,
			campId,
			rolloutId,
			plan.promotionId,
			current,
			predecessor,
			agent,
			operator,
			observer,
			policyDigest,
			manualOnly,
			5,
			0,
			duration,
			cooldown,
		]);
		const scope = hash([
			ceiling,
			incident,
			advice.evidence,
			advice.expiresAtMs,
		]);
		if (!grant) return { decision: "shadow", scope, ceiling } as const;
		const approved =
			grant.mode === "manual"
				? grant.scope === scope
				: grant.mode === "preauthorized" &&
					!manualOnly &&
					grant.scope === ceiling;
		if (
			!approved ||
			grant.owner !== operator ||
			!Number.isSafeInteger(grant.issuedAtMs) ||
			!Number.isSafeInteger(grant.expiresAtMs) ||
			grant.issuedAtMs > now ||
			grant.expiresAtMs < now + duration ||
			grant.expiresAtMs - grant.issuedAtMs > 3600000
		)
			return { decision: "denied" } as const;
		const receipt = hash([
			scope,
			grant.mode,
			grant.owner,
			grant.issuedAtMs,
			grant.expiresAtMs,
			measurement.atMs,
			now,
		]);
		attempts.add(incident);
		pending = { receipt, issued: now, deadline: now + duration };
		return {
			decision: "reduce",
			receipt,
			from: 5,
			to: 0,
			deadline: pending.deadline,
		} as const;
	}
	function stop(ctx: CdContext) {
		if (
			ctx.tenant !== tenant ||
			ctx.principal.kind !== "user" ||
			ctx.principal.id !== operator
		)
			return false;
		halted = true;
		return true;
	}
	function verify(receipt: string, sample: Measurement, ctx: CdContext) {
		const now = ctx.now();
		if (
			ctx.tenant !== tenant ||
			ctx.principal.kind !== "user" ||
			ctx.principal.id !== operator ||
			!pending ||
			!Number.isSafeInteger(now) ||
			pending.receipt !== receipt
		)
			return "denied";
		if (
			ctx.signal?.aborted ||
			sample.atMs <= pending.issued ||
			!observed(sample, 0, now)
		) {
			halted = true;
			return "escalate";
		}
		if (restoring !== undefined) return "awaiting-confirmation";
		if (halted || now >= pending.deadline) {
			restoring = now;
			return "restore";
		}
		return "reduced";
	}
	function restored(receipt: string, sample: Measurement, ctx: CdContext) {
		const now = ctx.now();
		if (
			ctx.tenant !== tenant ||
			ctx.principal.kind !== "user" ||
			ctx.principal.id !== operator ||
			!pending ||
			!Number.isSafeInteger(now) ||
			pending.receipt !== receipt ||
			ctx.signal?.aborted ||
			restoring === undefined ||
			sample.atMs <= restoring ||
			!observed(sample, 5, now)
		)
			return false;
		pending = undefined;
		restoring = undefined;
		next = now + cooldown;
		return true;
	}
	return Object.freeze({ trial, stop, verify, restored });
}
