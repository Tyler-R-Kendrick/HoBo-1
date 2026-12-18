import { createHash, timingSafeEqual } from "node:crypto";
import { clone, create } from "@bufbuild/protobuf";
import {
	AssignmentRejectionCode,
	type CapacityGroup,
	type CiDemand,
	CiDemandSchema,
	type ControllerIncarnation,
	EffectSchema,
	type ExecutionClaim,
	ExecutionClaimSchema,
	type ExecutionProfile,
	type OfferAdmission,
	OutboxSchema,
	type RunnerSlot,
	RunnerSlotSchema,
} from "../_generated/fleet_pb.js";
import {
	executionAccountId,
	type ParsedCiDemand,
	type ParsedStartBindingInput,
} from "./parse.js";
import { rejectFleet, transitionCiDemand } from "./state-machine.js";
import type {
	CompleteExecutionInput,
	ReserveCapacityInput,
} from "./strict-store.js";

export function positiveInteger(value: number, field: string): void {
	if (!Number.isSafeInteger(value) || value <= 0 || value > 0xffffffff)
		rejectFleet(
			AssignmentRejectionCode.FLEET_REJECTION_CODE_INVALID_RECORD,
			`invalid ${field}`,
		);
}

export function leaseDuration(value: number): void {
	if (!Number.isSafeInteger(value) || value < 1 || value > 300000)
		rejectFleet(
			AssignmentRejectionCode.FLEET_REJECTION_CODE_INVALID_RECORD,
			"invalid delivery lease",
		);
}

export function mergeDemand(existing: CiDemand, demand: ParsedCiDemand) {
	if (
		existing.policyRevision !== demand.policyRevision ||
		existing.requiredProfileId !== demand.requiredProfileId
	)
		rejectFleet(
			AssignmentRejectionCode.FLEET_REJECTION_CODE_DEMAND_CONFLICT,
			"demand identity changed policy or profile",
		);
	const updated = clone(CiDemandSchema, existing);
	updated.lastObservedAt =
		Date.parse(existing.lastObservedAt) >= Date.parse(demand.lastObservedAt)
			? existing.lastObservedAt
			: demand.lastObservedAt;
	const deliveries = new Set(updated.sourceDeliveryIds);
	for (const deliveryId of demand.sourceDeliveryIds) deliveries.add(deliveryId);
	updated.sourceDeliveryIds = [...deliveries].sort();
	if (existing.state === "observed" && demand.state === "eligible") {
		transitionCiDemand("observed", "eligible");
		updated.state = "eligible";
	}
	return updated;
}

export function checkReservationRevision(input: ReserveCapacityInput) {
	positiveInteger(input.expectedPolicyRevision, "policy revision");
	if (
		!Number.isSafeInteger(input.expectedCapacitySeq) ||
		input.expectedCapacitySeq < 0
	)
		rejectFleet(
			AssignmentRejectionCode.FLEET_REJECTION_CODE_INVALID_RECORD,
			"invalid capacity sequence",
		);
}

export function checkAdmission(
	input: ReserveCapacityInput,
	demand: CiDemand,
	current: ControllerIncarnation | undefined,
): asserts current is ControllerIncarnation {
	if (!current || input.slot.incarnationId !== current.id)
		rejectFleet(
			AssignmentRejectionCode.FLEET_REJECTION_CODE_INCARNATION_STALE,
			"slot belongs to a stale controller incarnation",
		);
	if (
		input.slot.state !== "reserved" ||
		input.slot.accountId !== executionAccountId(input.demandKey) ||
		input.slot.profileId !== demand.requiredProfileId ||
		demand.policyRevision !== input.expectedPolicyRevision
	)
		rejectFleet(
			AssignmentRejectionCode.FLEET_REJECTION_CODE_POLICY_REVISION_CONFLICT,
			"admission snapshot does not match demand",
		);
}

export function checkOffer(
	input: ReserveCapacityInput,
	offer: OfferAdmission | undefined,
) {
	if (!offer || offer.accountId !== input.slot.accountId)
		rejectFleet(
			AssignmentRejectionCode.FLEET_REJECTION_CODE_NOT_FOUND,
			"Offer admission not found",
		);
	if (offer.state !== "active")
		rejectFleet(
			AssignmentRejectionCode.FLEET_REJECTION_CODE_OFFER_REVOKED,
			"Offer is revoked",
		);
	if (
		offer.policyRevision !== input.expectedPolicyRevision ||
		offer.observationHash !== input.slot.offerObservationHash
	)
		rejectFleet(
			AssignmentRejectionCode.FLEET_REJECTION_CODE_OFFER_OBSERVATION_CONFLICT,
			"Offer observation or policy changed before admission",
		);
}

export function checkReservationPlan(
	input: ReserveCapacityInput,
	profile: ExecutionProfile | undefined,
) {
	requireFleetRecord(profile, "execution profile");
	if (profile.guarantee !== "start-fenced")
		rejectFleet(
			AssignmentRejectionCode.FLEET_REJECTION_CODE_GUARANTEE_REQUIRED,
			"strict admission requires a start-fenced profile",
		);
	if (
		input.effect.subjectType !== "runner-slot" ||
		input.effect.subjectId !== input.slot.id ||
		input.effect.state !== "planned" ||
		input.outbox.effectId !== input.effect.id ||
		input.outbox.state !== "pending"
	)
		rejectFleet(
			AssignmentRejectionCode.FLEET_REJECTION_CODE_INVALID_RECORD,
			"reservation effect/outbox linkage is invalid",
		);
}

export function checkGroup(
	input: ReserveCapacityInput,
	group: CapacityGroup | undefined,
): asserts group is CapacityGroup {
	requireFleetRecord(group, "capacity group");
	if (group.accountId !== executionAccountId(input.demandKey))
		rejectFleet(
			AssignmentRejectionCode.FLEET_REJECTION_CODE_CAPACITY_INELIGIBLE,
			"capacity group account does not match demand account",
		);
}

export function rejectReservation(
	input: ReserveCapacityInput,
	latest: CapacityGroup | undefined,
): never {
	if (latest?.seq !== input.expectedCapacitySeq)
		rejectFleet(
			AssignmentRejectionCode.FLEET_REJECTION_CODE_CAPACITY_CONFLICT,
			"capacity sequence changed before admission",
		);
	if (latest?.state !== "active")
		rejectFleet(
			AssignmentRejectionCode.FLEET_REJECTION_CODE_CAPACITY_INELIGIBLE,
			"capacity group is not active",
		);
	rejectFleet(
		AssignmentRejectionCode.FLEET_REJECTION_CODE_CAPACITY_EXHAUSTED,
		"capacity group has insufficient units",
	);
}

export function reservationRecords(input: ReserveCapacityInput, at: string) {
	const slot = clone(RunnerSlotSchema, input.slot);
	slot.createdAt = at;
	const effect = clone(EffectSchema, input.effect);
	effect.createdAt = at;
	const outbox = clone(OutboxSchema, input.outbox);
	outbox.createdAt = at;
	outbox.availableAt = at;
	return { slot, effect, outbox };
}

export function checkAssignment(
	input: ParsedStartBindingInput,
	slot: RunnerSlot,
	demand: CiDemand,
	current: ControllerIncarnation | undefined,
) {
	if (!current || slot.incarnationId !== current.id)
		rejectFleet(
			AssignmentRejectionCode.FLEET_REJECTION_CODE_INCARNATION_STALE,
			"runner slot incarnation is stale",
		);
	if (
		slot.accountId !== input.assignment.accountId ||
		slot.runnerName !== input.assignment.runnerName ||
		slot.profileId !== input.assignment.profileId ||
		demand.requiredProfileId !== slot.profileId ||
		slot.accountId !== executionAccountId(input.key)
	)
		rejectFleet(
			AssignmentRejectionCode.FLEET_REJECTION_CODE_ASSIGNMENT_MISMATCH,
			"verified assignment does not match slot or demand",
		);
	const expected = Buffer.from(slot.bindingSecretHash, "hex");
	const actual = createHash("sha256").update(input.bindingSecret).digest();
	if (expected.length !== actual.length || !timingSafeEqual(expected, actual))
		rejectFleet(
			AssignmentRejectionCode.FLEET_REJECTION_CODE_BINDING_SECRET_MISMATCH,
			"binding secret does not match slot",
		);
}

export function checkStartGroup(group: CapacityGroup | undefined) {
	if (!group || ["paused", "revoked"].includes(group.state))
		rejectFleet(
			AssignmentRejectionCode.FLEET_REJECTION_CODE_CAPACITY_INELIGIBLE,
			"worker or capacity group is not start-eligible",
		);
	if (group.state === "quarantined")
		rejectFleet(
			AssignmentRejectionCode.FLEET_REJECTION_CODE_QUARANTINED,
			"capacity group is quarantined",
		);
}

export function checkExistingClaim(
	existing: ExecutionClaim,
	input: ParsedStartBindingInput,
	slot: RunnerSlot,
) {
	if (
		existing.id !== input.claimId ||
		existing.runnerSlotId !== slot.id ||
		(existing.state !== "start-authorized" && existing.state !== "running")
	)
		rejectFleet(
			AssignmentRejectionCode.FLEET_REJECTION_CODE_EXECUTION_ALREADY_CLAIMED,
			"actual job is already claimed",
		);
}

export function checkUnboundSlot(slot: RunnerSlot) {
	if (slot.state === "bound")
		rejectFleet(
			AssignmentRejectionCode.FLEET_REJECTION_CODE_SLOT_ALREADY_BOUND,
			"runner slot is already bound to another job",
		);
	if (slot.state !== "registered")
		rejectFleet(
			AssignmentRejectionCode.FLEET_REJECTION_CODE_SLOT_NOT_REGISTERED,
			"runner slot is not registered",
		);
}

export function authorizedClaim(
	input: ParsedStartBindingInput,
	slot: RunnerSlot,
	at: string,
) {
	const claim = create(ExecutionClaimSchema, {
		id: input.claimId,
		key: input.key,
		runnerSlotId: slot.id,
		state: "start-authorized",
		profileId: slot.profileId,
		policyHash: slot.policyHash,
		offerId: slot.offerId,
		quoteHash: slot.quoteHash,
		startAuthorizedAt: at,
		incarnationId: slot.incarnationId,
	});
	return claim;
}

export function checkSettlement(
	claim: ExecutionClaim,
	input: CompleteExecutionInput,
) {
	const terminal = ["completed", "failed", "cancelled"].includes(claim.state);
	if (terminal && claim.state !== input.state)
		rejectFleet(
			AssignmentRejectionCode.FLEET_REJECTION_CODE_SETTLEMENT_CONFLICT,
			"execution claim already has a different terminal outcome",
		);
	if (
		input.actualStartedAt &&
		claim.actualStartedAt &&
		input.actualStartedAt !== claim.actualStartedAt
	)
		rejectFleet(
			AssignmentRejectionCode.FLEET_REJECTION_CODE_SETTLEMENT_CONFLICT,
			"actual start time is already pinned",
		);
	return terminal;
}

export function requireFleetRecord<T extends object>(
	record: T | undefined,
	name: string,
): asserts record is T {
	if (!record)
		rejectFleet(
			AssignmentRejectionCode.FLEET_REJECTION_CODE_NOT_FOUND,
			`${name} not found`,
		);
}
