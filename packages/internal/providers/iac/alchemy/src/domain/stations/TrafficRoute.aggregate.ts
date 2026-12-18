import * as Domain from "@alchemy.run/domain";
import * as Schema from "effect/Schema";
import {
	CloudBackendTarget,
	CutoverPhase,
	CutoverRefusalReason,
	decodeEpochMs,
	decodeNonNegativeCount,
	EpochMs,
	NonEmptyReason,
	NonNegativeCount,
	RampWeightPercent,
	requestedTtl,
	StabilityPolicy,
	TrafficRouteId,
	TtlObservation,
	TtlSeconds,
} from "./ids.js";

export class CutoverCooldownActive extends Domain.Rejection(
	"CutoverCooldownActive",
	{
		nextAllowedAtMs: EpochMs,
		nowMs: EpochMs,
	},
) {}

export class CutoverFlipLimitExceeded extends Domain.Rejection(
	"CutoverFlipLimitExceeded",
	{
		swapsInWindow: NonNegativeCount,
		maxSwapsPerWindow: StabilityPolicy.fields.maxSwapsPerWindow,
	},
) {}

export class CutoverPreconditionRefused extends Domain.Rejection(
	"CutoverPreconditionRefused",
	{
		reason: CutoverRefusalReason,
	},
) {}

export class CutoverNotInProgress extends Domain.Rejection(
	"CutoverNotInProgress",
	{
		phase: CutoverPhase,
	},
) {}

export class TrafficIncumbentRegistered extends Domain.Event(
	"TrafficIncumbentRegistered",
	{
		incumbent: CloudBackendTarget,
		ttlSeconds: TtlSeconds,
		policy: StabilityPolicy,
	},
) {}

export class BudgetMigrationProposed extends Domain.Event(
	"BudgetMigrationProposed",
	{
		from: CloudBackendTarget,
		to: CloudBackendTarget,
		reason: NonEmptyReason,
		proposedAtMs: EpochMs,
		swapsInWindow: NonNegativeCount,
		previousTtlSeconds: TtlSeconds,
	},
) {}

export class CutoverTtlLowered extends Domain.Event("CutoverTtlLowered", {
	ttlSeconds: TtlSeconds,
}) {}

export class CutoverRampAdvanced extends Domain.Event("CutoverRampAdvanced", {
	targetWeightPercent: RampWeightPercent,
	to: CloudBackendTarget,
}) {}

export class CutoverCompleted extends Domain.Event("CutoverCompleted", {
	incumbent: CloudBackendTarget,
	completedAtMs: EpochMs,
	swapsInWindow: NonNegativeCount,
}) {}

export class CutoverRolledBack extends Domain.Event("CutoverRolledBack", {
	restored: CloudBackendTarget,
	reason: NonEmptyReason,
	rolledBackAtMs: EpochMs,
	restoredTtlSeconds: TtlSeconds,
}) {}

export class CutoverReconciliationResolved extends Domain.Event(
	"CutoverReconciliationResolved",
	{
		incumbent: CloudBackendTarget,
		ttlSeconds: TtlSeconds,
		policy: StabilityPolicy,
		resolvedAtMs: EpochMs,
	},
) {}

export class CutoverReconciliationRequired extends Domain.Event(
	"CutoverReconciliationRequired",
	{
		reason: NonEmptyReason,
	},
) {}

export class RegisterTrafficIncumbent extends Domain.Command(
	"RegisterTrafficIncumbent",
	{
		input: {
			aggregateId: TrafficRouteId,
			incumbent: CloudBackendTarget,
			ttlSeconds: TtlSeconds,
			policy: StabilityPolicy,
		},
		events: [TrafficIncumbentRegistered],
		rejects: [CutoverPreconditionRefused],
	},
	{
		description:
			"Register the incumbent cloud backend target and stability policy for a traffic route.",
	},
) {}

export class ProposeBudgetMigration extends Domain.Command(
	"ProposeBudgetMigration",
	{
		input: {
			aggregateId: TrafficRouteId,
			to: CloudBackendTarget,
			reason: NonEmptyReason,
			nowMs: EpochMs,
			preconditionsMet: Schema.Boolean,
			expectedIncumbent: Schema.optional(CloudBackendTarget),
		},
		events: [BudgetMigrationProposed],
		rejects: [
			CutoverPreconditionRefused,
			CutoverCooldownActive,
			CutoverFlipLimitExceeded,
		],
	},
	{
		description:
			"Propose a budget-driven progressive migration between distinct cloud backend targets.",
	},
) {}

export class RecordTtlLowered extends Domain.Command(
	"RecordTtlLowered",
	{
		input: {
			expectedVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
			aggregateId: TrafficRouteId,
			evidence: TtlObservation,
		},
		events: [CutoverTtlLowered],
		rejects: [CutoverNotInProgress, CutoverPreconditionRefused],
	},
	{
		description:
			"Record that DNS TTL has been lowered prior to progressive traffic ramp.",
	},
) {}

export class RecordRampStep extends Domain.Command(
	"RecordRampStep",
	{
		input: {
			expectedVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
			aggregateId: TrafficRouteId,
			targetWeightPercent: RampWeightPercent,
		},
		events: [CutoverRampAdvanced],
		rejects: [CutoverNotInProgress, CutoverPreconditionRefused],
	},
	{
		description: "Record an observed healthy traffic weight ramp step.",
	},
) {}

export class CompleteTrafficCutover extends Domain.Command(
	"CompleteTrafficCutover",
	{
		input: {
			expectedVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
			aggregateId: TrafficRouteId,
			completedAtMs: EpochMs,
		},
		events: [CutoverCompleted],
		rejects: [CutoverNotInProgress, CutoverPreconditionRefused],
	},
	{
		description:
			"Complete progressive cutover and promote challenger backend to incumbent.",
	},
) {}

export class RollbackTrafficCutover extends Domain.Command(
	"RollbackTrafficCutover",
	{
		input: {
			expectedVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
			aggregateId: TrafficRouteId,
			reason: NonEmptyReason,
			rolledBackAtMs: EpochMs,
		},
		events: [CutoverRolledBack],
		rejects: [CutoverNotInProgress, CutoverPreconditionRefused],
	},
	{
		description: "Roll back progressive cutover to the incumbent backend.",
	},
) {}

export class FlagCutoverReconciliation extends Domain.Command(
	"FlagCutoverReconciliation",
	{
		input: { aggregateId: TrafficRouteId, reason: NonEmptyReason },
		events: [CutoverReconciliationRequired],
		rejects: [CutoverPreconditionRefused],
	},
	{
		description:
			"Flag ambiguous noRollback provider failure for manual or automated reconciliation.",
	},
) {}

export class ResolveTrafficCutoverReconciliation extends Domain.Command(
	"ResolveTrafficCutoverReconciliation",
	{
		input: {
			aggregateId: TrafficRouteId,
			expectedVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
			resolvedAtMs: EpochMs,
		},
		events: [CutoverReconciliationResolved],
		rejects: [CutoverPreconditionRefused],
	},
	{
		description:
			"Clear reconciliation-required state after operator confirms incumbent truth.",
	},
) {}

export const UnregisteredRouteState = Schema.TaggedStruct("Unregistered", {});

export const SteadyRouteState = Schema.TaggedStruct("Steady", {
	incumbent: CloudBackendTarget,
	policy: StabilityPolicy,
	ttlSeconds: TtlSeconds,
	swapsInWindow: NonNegativeCount,
	flipWindowStartMs: Schema.NullOr(EpochMs),
	lastCompletedAtMs: Schema.NullOr(EpochMs),
	lastRollbackAtMs: Schema.NullOr(EpochMs),
});

export const TtlLoweringRouteState = Schema.TaggedStruct("TtlLowering", {
	incumbent: CloudBackendTarget,
	challenger: CloudBackendTarget,
	policy: StabilityPolicy,
	ttlSeconds: TtlSeconds,
	registeredTtlSeconds: TtlSeconds,
	proposedAtMs: EpochMs,
	swapsInWindow: NonNegativeCount,
	flipWindowStartMs: Schema.NullOr(EpochMs),
	lastCompletedAtMs: Schema.NullOr(EpochMs),
});

export const RampingRouteState = Schema.TaggedStruct("Ramping", {
	incumbent: CloudBackendTarget,
	challenger: CloudBackendTarget,
	targetWeightPercent: RampWeightPercent,
	policy: StabilityPolicy,
	ttlSeconds: TtlSeconds,
	registeredTtlSeconds: TtlSeconds,
	proposedAtMs: EpochMs,
	swapsInWindow: NonNegativeCount,
	flipWindowStartMs: Schema.NullOr(EpochMs),
	lastCompletedAtMs: Schema.NullOr(EpochMs),
});

export const RolledBackRouteState = Schema.TaggedStruct("RolledBack", {
	incumbent: CloudBackendTarget,
	policy: StabilityPolicy,
	ttlSeconds: TtlSeconds,
	swapsInWindow: NonNegativeCount,
	flipWindowStartMs: Schema.NullOr(EpochMs),
	lastCompletedAtMs: Schema.NullOr(EpochMs),
	lastRollbackAtMs: Schema.NullOr(EpochMs),
	reason: NonEmptyReason,
});

export const ReconciliationRequiredRouteState = Schema.TaggedStruct(
	"ReconciliationRequired",
	{
		incumbent: CloudBackendTarget,
		policy: StabilityPolicy,
		ttlSeconds: TtlSeconds,
		swapsInWindow: NonNegativeCount,
		flipWindowStartMs: Schema.NullOr(EpochMs),
		lastCompletedAtMs: Schema.NullOr(EpochMs),
		lastRollbackAtMs: Schema.NullOr(EpochMs),
		proposedAtMs: Schema.NullOr(EpochMs),
		reason: NonEmptyReason,
	},
);

export const TrafficRouteState = Schema.Union([
	UnregisteredRouteState,
	SteadyRouteState,
	TtlLoweringRouteState,
	RampingRouteState,
	RolledBackRouteState,
	ReconciliationRequiredRouteState,
]);
export type TrafficRouteState = typeof TrafficRouteState.Type;

const ZERO_COUNT = decodeNonNegativeCount(0);
const ZERO_WEIGHT = Schema.decodeSync(RampWeightPercent)(0);

const INITIAL_TRAFFIC_ROUTE_STATE: TrafficRouteState = {
	_tag: "Unregistered",
};

export function staleResolution(
	state: Pick<
		typeof ReconciliationRequiredRouteState.Type,
		"proposedAtMs" | "lastRollbackAtMs" | "lastCompletedAtMs"
	>,
	resolvedAtMs: EpochMs,
): boolean {
	return (
		(state.lastCompletedAtMs !== null &&
			resolvedAtMs < state.lastCompletedAtMs) ||
		(state.lastRollbackAtMs !== null &&
			resolvedAtMs < state.lastRollbackAtMs) ||
		(state.proposedAtMs !== null && resolvedAtMs < state.proposedAtMs)
	);
}

function sameTarget(
	left: CloudBackendTarget,
	right: CloudBackendTarget,
): boolean {
	return left.provider === right.provider && left.backendId === right.backendId;
}

type SwapWindowState = {
	swapsInWindow: NonNegativeCount;
	flipWindowStartMs: EpochMs | null;
	policy: StabilityPolicy;
};

function decayFlipWindow(
	state: SwapWindowState,
	nowMs: EpochMs,
): SwapWindowState {
	if (
		state.flipWindowStartMs !== null &&
		nowMs - state.flipWindowStartMs > state.policy.flipWindowMs
	) {
		return {
			...state,
			swapsInWindow: ZERO_COUNT,
			flipWindowStartMs: null,
		};
	}
	return state;
}

interface SwapWindowAfterCompletion {
	readonly swapsInWindow: NonNegativeCount;
	readonly flipWindowStartMs: EpochMs;
}

function swapsAfterCompletion(
	state: SwapWindowState,
	completedAtMs: EpochMs,
): SwapWindowAfterCompletion {
	const decayed = decayFlipWindow(state, completedAtMs);
	if (
		decayed.flipWindowStartMs === null ||
		completedAtMs - decayed.flipWindowStartMs > decayed.policy.flipWindowMs
	) {
		return {
			swapsInWindow: decodeNonNegativeCount(1),
			flipWindowStartMs: completedAtMs,
		};
	}
	return {
		swapsInWindow: decodeNonNegativeCount(decayed.swapsInWindow + 1),
		flipWindowStartMs: decayed.flipWindowStartMs,
	};
}

export class TrafficRoute extends Domain.Aggregate("TrafficRoute", {
	id: TrafficRouteId,
	state: TrafficRouteState,
	initial: INITIAL_TRAFFIC_ROUTE_STATE,
	invariants: {
		swapCapacity: (state) =>
			(state._tag !== "TtlLowering" && state._tag !== "Ramping") ||
			state.swapsInWindow < state.policy.maxSwapsPerWindow,
	},
	transitions: {
		challengerOrigin: ({ before, after, command }) =>
			(after._tag !== "TtlLowering" && after._tag !== "Ramping") ||
			(command._tag === "ProposeBudgetMigration"
				? after.challenger.provider === command.to.provider
				: (before._tag === "TtlLowering" || before._tag === "Ramping") &&
					after.challenger.provider === before.challenger.provider),
		providerOrigin: ({ before, after, command }) => {
			if (after._tag === "Unregistered" || after.incumbent === null)
				return true;
			if (command._tag === "RegisterTrafficIncumbent")
				return (
					command.incumbent.provider === after.incumbent.provider &&
					command.incumbent.backendId === after.incumbent.backendId
				);
			if (command._tag === "CompleteTrafficCutover")
				return (
					before._tag === "Ramping" &&
					before.challenger.provider === after.incumbent.provider &&
					before.challenger.backendId === after.incumbent.backendId
				);
			return (
				before._tag !== "Unregistered" &&
				before.incumbent !== null &&
				before.incumbent.provider === after.incumbent.provider &&
				before.incumbent.backendId === after.incumbent.backendId
			);
		},
		loweredBeforeRamp: ({ before, after, command }) =>
			command._tag !== "RecordTtlLowered" ||
			(before._tag === "TtlLowering" &&
				after._tag === "Ramping" &&
				command.evidence.previousTtlSeconds === before.registeredTtlSeconds &&
				after.ttlSeconds === command.evidence.loweredTtlSeconds &&
				command.evidence.waitedSeconds >= before.registeredTtlSeconds &&
				after.ttlSeconds === requestedTtl(before.registeredTtlSeconds) &&
				after.targetWeightPercent === 0),
		increasingTraffic: ({ before, after, command }) =>
			command._tag !== "RecordRampStep" ||
			(before._tag === "Ramping" &&
				after._tag === "Ramping" &&
				after.targetWeightPercent > before.targetWeightPercent &&
				after.targetWeightPercent === command.targetWeightPercent),
		proposalClock: ({ before, after, command }) =>
			(after._tag !== "TtlLowering" && after._tag !== "Ramping") ||
			(command._tag === "ProposeBudgetMigration"
				? after.proposedAtMs === command.nowMs
				: (before._tag === "TtlLowering" || before._tag === "Ramping") &&
					after.proposedAtMs === before.proposedAtMs),
		resolutionClock: ({ before, command, after }) =>
			command._tag !== "ResolveTrafficCutoverReconciliation" ||
			(before._tag === "ReconciliationRequired" &&
				after._tag === "Steady" &&
				!staleResolution(before, command.resolvedAtMs) &&
				after.lastCompletedAtMs === command.resolvedAtMs &&
				after.lastRollbackAtMs === before.lastRollbackAtMs),
		completedRamp: ({ before, after, command }) =>
			command._tag !== "CompleteTrafficCutover" ||
			(before._tag === "Ramping" &&
				before.targetWeightPercent === 100 &&
				command.completedAtMs >= before.proposedAtMs &&
				after._tag === "Steady"),
		rollback: ({ before, after, command }) =>
			command._tag !== "RollbackTrafficCutover" ||
			((before._tag === "Ramping" || before._tag === "TtlLowering") &&
				command.rolledBackAtMs >= before.proposedAtMs &&
				after._tag === "RolledBack" &&
				after.ttlSeconds === before.registeredTtlSeconds),
		migrationBinding: ({ before, command, after }) =>
			command._tag !== "ProposeBudgetMigration" ||
			((before._tag === "Steady" || before._tag === "RolledBack") &&
				after._tag === "TtlLowering" &&
				command.preconditionsMet &&
				(!command.expectedIncumbent ||
					sameTarget(before.incumbent, command.expectedIncumbent)) &&
				sameTarget(after.challenger, command.to) &&
				!sameTarget(before.incumbent, command.to)),
	},
	keyOf: (command) => command.aggregateId,
	commands: [
		RegisterTrafficIncumbent,
		ProposeBudgetMigration,
		RecordTtlLowered,
		RecordRampStep,
		CompleteTrafficCutover,
		RollbackTrafficCutover,
		FlagCutoverReconciliation,
		ResolveTrafficCutoverReconciliation,
	],
	decide: {
		RegisterTrafficIncumbent: (state, cmd) => {
			if (state._tag === "ReconciliationRequired") {
				return new CutoverPreconditionRefused({
					reason: "reconciliation-pending",
				});
			}
			if (state._tag === "Steady" || state._tag === "RolledBack") {
				return new CutoverPreconditionRefused({
					reason: "incumbent-already-registered",
				});
			}
			if (state._tag === "TtlLowering" || state._tag === "Ramping") {
				return new CutoverPreconditionRefused({
					reason: "cutover-already-in-progress",
				});
			}
			return [
				new TrafficIncumbentRegistered({
					incumbent: cmd.incumbent,
					ttlSeconds: cmd.ttlSeconds,
					policy: cmd.policy,
				}),
			];
		},
		ProposeBudgetMigration: (state, cmd, ctx) => {
			if (ctx.version > 9007199254740991 - 104) {
				return new CutoverPreconditionRefused({
					reason: "preconditions-failed",
				});
			}

			switch (state._tag) {
				case "Unregistered":
					return new CutoverPreconditionRefused({
						reason: "incumbent-not-registered",
					});
				case "ReconciliationRequired":
					return new CutoverPreconditionRefused({
						reason: "reconciliation-pending",
					});
				case "TtlLowering":
				case "Ramping":
					return new CutoverPreconditionRefused({
						reason: "cutover-already-in-progress",
					});
				case "Steady":
				case "RolledBack": {
					const windowed = decayFlipWindow(
						{
							swapsInWindow: state.swapsInWindow,
							flipWindowStartMs: state.flipWindowStartMs,
							policy: state.policy,
						},
						cmd.nowMs,
					);
					if (sameTarget(state.incumbent, cmd.to)) {
						return new CutoverPreconditionRefused({
							reason: "target-matches-incumbent",
						});
					}
					if (
						!cmd.preconditionsMet ||
						(cmd.expectedIncumbent &&
							!sameTarget(state.incumbent, cmd.expectedIncumbent))
					) {
						return new CutoverPreconditionRefused({
							reason: "preconditions-failed",
						});
					}
					if (
						state.lastCompletedAtMs !== null &&
						state.lastCompletedAtMs > 9007199254740991 - state.policy.cooldownMs
					) {
						return new CutoverPreconditionRefused({
							reason: "preconditions-failed",
						});
					}
					if (
						state.lastCompletedAtMs !== null &&
						cmd.nowMs < state.lastCompletedAtMs + state.policy.cooldownMs
					) {
						return new CutoverCooldownActive({
							nextAllowedAtMs: decodeEpochMs(
								state.lastCompletedAtMs + state.policy.cooldownMs,
							),
							nowMs: cmd.nowMs,
						});
					}
					if (
						state.lastRollbackAtMs !== null &&
						state.lastRollbackAtMs >
							9007199254740991 - state.policy.rollbackCooldownMs
					) {
						return new CutoverPreconditionRefused({
							reason: "preconditions-failed",
						});
					}
					if (
						state.lastRollbackAtMs !== null &&
						cmd.nowMs < state.lastRollbackAtMs + state.policy.rollbackCooldownMs
					) {
						return new CutoverCooldownActive({
							nextAllowedAtMs: decodeEpochMs(
								state.lastRollbackAtMs + state.policy.rollbackCooldownMs,
							),
							nowMs: cmd.nowMs,
						});
					}
					if (windowed.swapsInWindow >= state.policy.maxSwapsPerWindow) {
						return new CutoverFlipLimitExceeded({
							swapsInWindow: windowed.swapsInWindow,
							maxSwapsPerWindow: state.policy.maxSwapsPerWindow,
						});
					}
					if (state.ttlSeconds <= 5) {
						return new CutoverPreconditionRefused({
							reason: "ttl-not-lowered",
						});
					}
					if (
						state.ttlSeconds > 9007199254740 ||
						cmd.nowMs > 9007199254740991 - state.ttlSeconds * 1000
					) {
						return new CutoverPreconditionRefused({
							reason: "preconditions-failed",
						});
					}
					return [
						new BudgetMigrationProposed({
							from: state.incumbent,
							to: cmd.to,
							reason: cmd.reason,
							proposedAtMs: cmd.nowMs,
							swapsInWindow: windowed.swapsInWindow,
							previousTtlSeconds: state.ttlSeconds,
						}),
					];
				}
			}
		},
		RecordTtlLowered: (state, cmd, ctx) => {
			if (
				ctx.version !== cmd.expectedVersion ||
				ctx.version >= 9007199254740991 - 1
			) {
				return new CutoverPreconditionRefused({
					reason: "preconditions-failed",
				});
			}

			if (state._tag !== "TtlLowering") {
				return new CutoverNotInProgress({ phase: state._tag });
			}
			if (cmd.evidence.previousTtlSeconds !== state.registeredTtlSeconds) {
				return new CutoverPreconditionRefused({
					reason: "ttl-not-lowered",
				});
			}
			if (cmd.evidence.waitedSeconds < state.registeredTtlSeconds)
				return new CutoverPreconditionRefused({
					reason: "ttl-wait-insufficient",
				});
			if (
				cmd.evidence.loweredTtlSeconds !==
				requestedTtl(state.registeredTtlSeconds)
			) {
				return new CutoverPreconditionRefused({
					reason: "ttl-not-lowered",
				});
			}
			return [
				new CutoverTtlLowered({
					ttlSeconds: cmd.evidence.loweredTtlSeconds,
				}),
			];
		},
		RecordRampStep: (state, cmd, ctx) => {
			if (
				ctx.version !== cmd.expectedVersion ||
				ctx.version >= 9007199254740991 - 1
			) {
				return new CutoverPreconditionRefused({
					reason: "preconditions-failed",
				});
			}

			if (state._tag !== "Ramping") {
				return new CutoverNotInProgress({ phase: state._tag });
			}
			if (cmd.targetWeightPercent <= state.targetWeightPercent) {
				return new CutoverPreconditionRefused({
					reason: "ramp-not-monotonic",
				});
			}
			return [
				new CutoverRampAdvanced({
					targetWeightPercent: cmd.targetWeightPercent,
					to: state.challenger,
				}),
			];
		},
		CompleteTrafficCutover: (state, cmd, ctx) => {
			if (
				ctx.version !== cmd.expectedVersion ||
				ctx.version >= 9007199254740991 - 1
			) {
				return new CutoverPreconditionRefused({
					reason: "preconditions-failed",
				});
			}

			if (state._tag !== "Ramping") {
				return new CutoverNotInProgress({ phase: state._tag });
			}
			if (state.targetWeightPercent !== 100) {
				return new CutoverPreconditionRefused({
					reason: "ramp-incomplete",
				});
			}
			if (cmd.completedAtMs < state.proposedAtMs) {
				return new CutoverPreconditionRefused({
					reason: "preconditions-failed",
				});
			}
			const nextWindow = swapsAfterCompletion(
				{
					swapsInWindow: state.swapsInWindow,
					flipWindowStartMs: state.flipWindowStartMs,
					policy: state.policy,
				},
				cmd.completedAtMs,
			);
			return [
				new CutoverCompleted({
					incumbent: state.challenger,
					completedAtMs: cmd.completedAtMs,
					swapsInWindow: nextWindow.swapsInWindow,
				}),
			];
		},
		RollbackTrafficCutover: (state, cmd, ctx) => {
			if (
				ctx.version !== cmd.expectedVersion ||
				ctx.version >= 9007199254740991 - 1
			) {
				return new CutoverPreconditionRefused({
					reason: "preconditions-failed",
				});
			}

			if (state._tag !== "TtlLowering" && state._tag !== "Ramping") {
				return new CutoverNotInProgress({ phase: state._tag });
			}
			if (cmd.rolledBackAtMs < state.proposedAtMs) {
				return new CutoverPreconditionRefused({
					reason: "preconditions-failed",
				});
			}
			return [
				new CutoverRolledBack({
					restored: state.incumbent,
					reason: cmd.reason,
					rolledBackAtMs: cmd.rolledBackAtMs,
					restoredTtlSeconds: state.registeredTtlSeconds,
				}),
			];
		},
		FlagCutoverReconciliation: (state, cmd, ctx) => {
			if (state._tag === "Unregistered") {
				return new CutoverPreconditionRefused({
					reason: "incumbent-not-registered",
				});
			}
			if (ctx.version >= 9007199254740991) {
				return new CutoverPreconditionRefused({
					reason: "preconditions-failed",
				});
			}
			return [new CutoverReconciliationRequired({ reason: cmd.reason })];
		},
		ResolveTrafficCutoverReconciliation: (state, cmd, ctx) => {
			if (
				ctx.version !== cmd.expectedVersion ||
				ctx.version >= 9007199254740991 - 1
			) {
				return new CutoverPreconditionRefused({
					reason: "preconditions-failed",
				});
			}
			if (state._tag !== "ReconciliationRequired") {
				return new CutoverPreconditionRefused({
					reason: "not-awaiting-reconciliation",
				});
			}
			if (staleResolution(state, cmd.resolvedAtMs)) {
				return new CutoverPreconditionRefused({
					reason: "preconditions-failed",
				});
			}
			return [
				new CutoverReconciliationResolved({
					incumbent: state.incumbent,
					ttlSeconds: state.ttlSeconds,
					policy: state.policy,
					resolvedAtMs: cmd.resolvedAtMs,
				}),
			];
		},
	},
	evolve: {
		TrafficIncumbentRegistered: (state, event) => {
			if (state._tag !== "Unregistered") {
				return state;
			}
			return {
				_tag: "Steady" as const,
				incumbent: event.incumbent,
				ttlSeconds: event.ttlSeconds,
				lastRollbackAtMs: null,
				lastCompletedAtMs: null,
				policy: event.policy,
				swapsInWindow: ZERO_COUNT,
				flipWindowStartMs: null,
			};
		},
		BudgetMigrationProposed: (state, event) => {
			if (state._tag !== "Steady" && state._tag !== "RolledBack") {
				return state;
			}
			const windowed = decayFlipWindow(state, event.proposedAtMs);
			return {
				_tag: "TtlLowering" as const,
				incumbent: state.incumbent,
				challenger: event.to,
				policy: state.policy,
				ttlSeconds: state.ttlSeconds,
				registeredTtlSeconds: event.previousTtlSeconds,
				proposedAtMs: event.proposedAtMs,
				swapsInWindow: windowed.swapsInWindow,
				flipWindowStartMs: windowed.flipWindowStartMs,
				lastCompletedAtMs: state.lastCompletedAtMs,
			};
		},
		CutoverTtlLowered: (state, event) => {
			if (state._tag !== "TtlLowering") {
				return state;
			}
			return {
				_tag: "Ramping" as const,
				incumbent: state.incumbent,
				challenger: state.challenger,
				targetWeightPercent: ZERO_WEIGHT,
				policy: state.policy,
				ttlSeconds: event.ttlSeconds,
				registeredTtlSeconds: state.registeredTtlSeconds,
				proposedAtMs: state.proposedAtMs,
				swapsInWindow: state.swapsInWindow,
				flipWindowStartMs: state.flipWindowStartMs,
				lastCompletedAtMs: state.lastCompletedAtMs,
			};
		},
		CutoverRampAdvanced: (state, event) => {
			if (state._tag !== "Ramping") {
				return state;
			}
			return {
				_tag: "Ramping" as const,
				incumbent: state.incumbent,
				challenger: state.challenger,
				targetWeightPercent: event.targetWeightPercent,
				policy: state.policy,
				ttlSeconds: state.ttlSeconds,
				registeredTtlSeconds: state.registeredTtlSeconds,
				proposedAtMs: state.proposedAtMs,
				swapsInWindow: state.swapsInWindow,
				flipWindowStartMs: state.flipWindowStartMs,
				lastCompletedAtMs: state.lastCompletedAtMs,
			};
		},
		CutoverCompleted: (state, event) => {
			if (state._tag !== "Ramping") {
				return state;
			}
			const nextWindow = swapsAfterCompletion(
				{
					swapsInWindow: state.swapsInWindow,
					flipWindowStartMs: state.flipWindowStartMs,
					policy: state.policy,
				},
				event.completedAtMs,
			);
			return {
				_tag: "Steady" as const,
				lastRollbackAtMs: null,
				incumbent: event.incumbent,
				policy: state.policy,
				ttlSeconds: state.ttlSeconds,
				swapsInWindow: nextWindow.swapsInWindow,
				flipWindowStartMs: nextWindow.flipWindowStartMs,
				lastCompletedAtMs: event.completedAtMs,
			};
		},
		CutoverRolledBack: (state, event) => {
			if (state._tag !== "TtlLowering" && state._tag !== "Ramping") {
				return state;
			}
			return {
				_tag: "RolledBack" as const,
				incumbent: event.restored,
				policy: state.policy,
				ttlSeconds: event.restoredTtlSeconds,
				swapsInWindow: state.swapsInWindow,
				flipWindowStartMs: state.flipWindowStartMs,
				lastCompletedAtMs: state.lastCompletedAtMs,
				lastRollbackAtMs: event.rolledBackAtMs,
				reason: event.reason,
			};
		},
		CutoverReconciliationRequired: (state, event) => {
			if (state._tag === "Unregistered") {
				return state;
			}
			return {
				_tag: "ReconciliationRequired" as const,
				incumbent: state.incumbent,
				policy: state.policy,
				ttlSeconds: state.ttlSeconds,
				swapsInWindow: state.swapsInWindow,
				lastCompletedAtMs: state.lastCompletedAtMs,
				lastRollbackAtMs:
					state._tag === "Ramping" || state._tag === "TtlLowering"
						? null
						: state.lastRollbackAtMs,
				proposedAtMs:
					state._tag === "Steady" || state._tag === "RolledBack"
						? null
						: state.proposedAtMs,
				flipWindowStartMs: state.flipWindowStartMs,
				reason: event.reason,
			};
		},
		CutoverReconciliationResolved: (state, event) => {
			if (
				state._tag !== "ReconciliationRequired" ||
				staleResolution(state, event.resolvedAtMs)
			) {
				return state;
			}
			return {
				_tag: "Steady" as const,
				incumbent: state.incumbent,
				policy: state.policy,
				ttlSeconds: state.ttlSeconds,
				swapsInWindow: state.swapsInWindow,
				flipWindowStartMs: state.flipWindowStartMs,
				lastCompletedAtMs: event.resolvedAtMs,
				lastRollbackAtMs: state.lastRollbackAtMs,
			};
		},
	},
}) {}
