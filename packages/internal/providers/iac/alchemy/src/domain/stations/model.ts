import * as Domain from "@alchemy.run/domain";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { RoutingSignal } from "../backend-routing/RoutingSignal.aggregate.js";
import { requireNextSequence } from "../view-sequence.js";
import {
	CloudBackendTarget,
	decodeNonNegativeCount,
	decodeProgressiveRampPlan,
	decodeRampWeightPercent,
	decodeTtlSeconds,
	EpochMs,
	NonEmptyReason,
	NonNegativeCount,
	RampWeightPercent,
	requestedTtl,
	TtlSeconds,
} from "./ids.js";
import {
	ExecuteProgressiveCutover,
	ExecuteProgressiveCutoverLive,
} from "./ProgressiveCutover.saga.js";
import {
	BudgetMigrationProposed,
	staleResolution,
	TrafficRoute,
} from "./TrafficRoute.aggregate.js";

const DEFAULT_RAMP_PLAN = decodeProgressiveRampPlan([
	decodeRampWeightPercent(10),
	decodeRampWeightPercent(50),
	decodeRampWeightPercent(100),
]);
const ZERO_SWAPS = decodeNonNegativeCount(0);
const ZERO_WEIGHT = decodeRampWeightPercent(0);

export class StartCutoverPolicy extends Domain.Policy("StartCutoverPolicy", {
	from: TrafficRoute,
	on: [BudgetMigrationProposed],
}) {}

export const StartCutoverPolicyLive = StartCutoverPolicy.toLayer(
	Effect.gen(function* () {
		const runCutover = yield* ExecuteProgressiveCutover;
		return Effect.fn(function* ({ source, event, envelope }) {
			yield* runCutover.start(
				`${String(envelope.seq).padStart(16, "0")}/${source.id}`,
				{
					routeId: source.id,
					proposalVersion: envelope.seq,
					to: event.to,
					rampPlan: DEFAULT_RAMP_PLAN,
					lowTtlSeconds: decodeTtlSeconds(
						requestedTtl(event.previousTtlSeconds),
					),
					previousTtlSeconds: event.previousTtlSeconds,
					proposedAtMs: event.proposedAtMs,
				},
			);
		});
	}),
);

export const UnregisteredRouteView = Schema.TaggedStruct("Unregistered", {
	sourceVersion: Schema.Int,
});

export const SteadyRouteView = Schema.TaggedStruct("Steady", {
	sourceVersion: Schema.Int,
	incumbent: CloudBackendTarget,
	ttlSeconds: TtlSeconds,
	lastCompletedAtMs: Schema.NullOr(EpochMs),
	lastRollbackAtMs: Schema.NullOr(EpochMs),
	swapsCompleted: NonNegativeCount,
});

export const TtlLoweringRouteView = Schema.TaggedStruct("TtlLowering", {
	sourceVersion: Schema.Int,
	incumbent: CloudBackendTarget,
	challenger: CloudBackendTarget,
	ttlSeconds: TtlSeconds,
	lastCompletedAtMs: Schema.NullOr(EpochMs),
	proposedAtMs: EpochMs,
	swapsCompleted: NonNegativeCount,
});

export const RampingRouteView = Schema.TaggedStruct("Ramping", {
	sourceVersion: Schema.Int,
	incumbent: CloudBackendTarget,
	challenger: CloudBackendTarget,
	targetWeightPercent: RampWeightPercent,
	ttlSeconds: TtlSeconds,
	lastCompletedAtMs: Schema.NullOr(EpochMs),
	proposedAtMs: EpochMs,
	swapsCompleted: NonNegativeCount,
});

export const RolledBackRouteView = Schema.TaggedStruct("RolledBack", {
	sourceVersion: Schema.Int,
	incumbent: CloudBackendTarget,
	ttlSeconds: TtlSeconds,
	lastCompletedAtMs: Schema.NullOr(EpochMs),
	lastRollbackAtMs: Schema.NullOr(EpochMs),
	swapsCompleted: NonNegativeCount,
	reason: NonEmptyReason,
});

export const ReconciliationRequiredRouteView = Schema.TaggedStruct(
	"ReconciliationRequired",
	{
		sourceVersion: Schema.Int,
		incumbent: CloudBackendTarget,
		ttlSeconds: TtlSeconds,
		lastCompletedAtMs: Schema.NullOr(EpochMs),
		lastRollbackAtMs: Schema.NullOr(EpochMs),
		proposedAtMs: Schema.NullOr(EpochMs),
		swapsCompleted: NonNegativeCount,
		reason: NonEmptyReason,
	},
);

export const TrafficRoutingViewState = Schema.Union([
	UnregisteredRouteView,
	SteadyRouteView,
	TtlLoweringRouteView,
	RampingRouteView,
	RolledBackRouteView,
	ReconciliationRequiredRouteView,
]);
export type TrafficRoutingViewState = typeof TrafficRoutingViewState.Type;

const INITIAL_VIEW_STATE: TrafficRoutingViewState = {
	_tag: "Unregistered",
	sourceVersion: 0,
};

export class TrafficRoutingView extends Domain.View("TrafficRoutingView", {
	from: [TrafficRoute],
	key: TrafficRoute,
	state: TrafficRoutingViewState,
	initial: INITIAL_VIEW_STATE,
	version: 1,
	evolve: {
		TrafficIncumbentRegistered: (state, event, { envelope }) => {
			requireNextSequence(state.sourceVersion, envelope.seq);
			if (state._tag !== "Unregistered") {
				return state;
			}
			return {
				_tag: "Steady" as const,
				sourceVersion: envelope.seq,
				incumbent: event.incumbent,
				ttlSeconds: event.ttlSeconds,
				lastRollbackAtMs: null,
				lastCompletedAtMs: null,
				swapsCompleted: ZERO_SWAPS,
			};
		},
		BudgetMigrationProposed: (state, event, { envelope }) => {
			requireNextSequence(state.sourceVersion, envelope.seq);
			if (state._tag !== "Steady" && state._tag !== "RolledBack") {
				return state;
			}
			return {
				_tag: "TtlLowering" as const,
				sourceVersion: envelope.seq,
				incumbent: state.incumbent,
				challenger: event.to,
				ttlSeconds: state.ttlSeconds,
				lastCompletedAtMs: state.lastCompletedAtMs,
				proposedAtMs: event.proposedAtMs,
				swapsCompleted: event.swapsInWindow,
			};
		},
		CutoverTtlLowered: (state, event, { envelope }) => {
			requireNextSequence(state.sourceVersion, envelope.seq);
			if (state._tag !== "TtlLowering") {
				return state;
			}
			return {
				_tag: "Ramping" as const,
				sourceVersion: envelope.seq,
				incumbent: state.incumbent,
				challenger: state.challenger,
				targetWeightPercent: ZERO_WEIGHT,
				ttlSeconds: event.ttlSeconds,
				lastCompletedAtMs: state.lastCompletedAtMs,
				proposedAtMs: state.proposedAtMs,
				swapsCompleted: state.swapsCompleted,
			};
		},
		CutoverRampAdvanced: (state, event, { envelope }) => {
			requireNextSequence(state.sourceVersion, envelope.seq);
			if (state._tag !== "Ramping") {
				return state;
			}
			return {
				_tag: "Ramping" as const,
				sourceVersion: envelope.seq,
				incumbent: state.incumbent,
				challenger: state.challenger,
				targetWeightPercent: event.targetWeightPercent,
				ttlSeconds: state.ttlSeconds,
				lastCompletedAtMs: state.lastCompletedAtMs,
				proposedAtMs: state.proposedAtMs,
				swapsCompleted: state.swapsCompleted,
			};
		},
		CutoverCompleted: (state, event, { envelope }) => {
			requireNextSequence(state.sourceVersion, envelope.seq);
			if (state._tag !== "Ramping") {
				return state;
			}
			return {
				_tag: "Steady" as const,
				sourceVersion: envelope.seq,
				incumbent: event.incumbent,
				ttlSeconds: state.ttlSeconds,
				lastCompletedAtMs: event.completedAtMs,
				lastRollbackAtMs: null,
				swapsCompleted: event.swapsInWindow,
			};
		},
		CutoverRolledBack: (state, event, { envelope }) => {
			requireNextSequence(state.sourceVersion, envelope.seq);
			if (state._tag !== "TtlLowering" && state._tag !== "Ramping") {
				return state;
			}
			return {
				_tag: "RolledBack" as const,
				sourceVersion: envelope.seq,
				incumbent: event.restored,
				ttlSeconds: event.restoredTtlSeconds,
				lastCompletedAtMs: state.lastCompletedAtMs,
				lastRollbackAtMs: event.rolledBackAtMs,
				swapsCompleted: state.swapsCompleted,
				reason: event.reason,
			};
		},
		CutoverReconciliationRequired: (state, event, { envelope }) => {
			requireNextSequence(state.sourceVersion, envelope.seq);
			if (state._tag === "Unregistered") {
				return state;
			}
			return {
				_tag: "ReconciliationRequired" as const,
				sourceVersion: envelope.seq,
				incumbent: state.incumbent,

				ttlSeconds: state.ttlSeconds,
				swapsCompleted: state.swapsCompleted,
				lastCompletedAtMs: state.lastCompletedAtMs,
				lastRollbackAtMs:
					state._tag === "Ramping" || state._tag === "TtlLowering"
						? null
						: state.lastRollbackAtMs,
				proposedAtMs:
					state._tag === "Steady" || state._tag === "RolledBack"
						? null
						: state.proposedAtMs,

				reason: event.reason,
			};
		},
		CutoverReconciliationResolved: (state, event, { envelope }) => {
			requireNextSequence(state.sourceVersion, envelope.seq);
			if (
				state._tag !== "ReconciliationRequired" ||
				staleResolution(state, event.resolvedAtMs)
			) {
				return state;
			}
			return {
				_tag: "Steady" as const,
				sourceVersion: envelope.seq,
				incumbent: state.incumbent,

				ttlSeconds: state.ttlSeconds,
				swapsCompleted: state.swapsCompleted,

				lastCompletedAtMs: event.resolvedAtMs,
				lastRollbackAtMs: state.lastRollbackAtMs,
			};
		},
	},
}) {}

export class StationRouting extends Domain.Model(
	"StationRouting",
	{
		aggregates: [TrafficRoute, RoutingSignal],
		views: [TrafficRoutingView],
		policies: [StartCutoverPolicy],
		sagas: [ExecuteProgressiveCutover],
	},
	{
		description:
			"Budget-driven progressive traffic routing and cutover between registered hosting backends.",
	},
) {}

export class StationRoutingApi extends Domain.Api(
	"StationRoutingApi",
	{
		model: StationRouting,
		commands: [
			"RegisterTrafficIncumbent",
			"ProposeBudgetMigration",
			"FlagCutoverReconciliation",
			"ResolveTrafficCutoverReconciliation",
		],
		views: ["TrafficRoutingView"],
	},
	{
		description:
			"Control API for Station progressive traffic routing and cutover.",
	},
) {}

export const StationRoutingHandlers = Layer.mergeAll(
	StartCutoverPolicyLive,
	ExecuteProgressiveCutoverLive,
);
