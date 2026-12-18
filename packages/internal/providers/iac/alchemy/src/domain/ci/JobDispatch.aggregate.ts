import * as Domain from "@alchemy.run/domain";
import * as Schema from "effect/Schema";
import {
	ExternalRunnerId,
	JobConclusion,
	JobDispatchId,
	JobDispatchStatusTag,
	JobRequirements,
	NonEmptyReason,
	NonNegativeMicros,
	PositiveAttempts,
	PositiveSeconds,
	RunnerLabel,
	RunnerPoolId,
	RunnerTier,
	SlotId,
	StationId,
} from "./ids.js";

export class JobNotQueued extends Domain.Rejection("JobNotQueued", {
	currentState: JobDispatchStatusTag,
}) {}

export class StartBindingConflict extends Domain.Rejection(
	"StartBindingConflict",
	{
		boundSlotId: SlotId,
		boundPoolId: RunnerPoolId,
		attemptedSlotId: SlotId,
	},
) {}

export class JobNotBound extends Domain.Rejection("JobNotBound", {
	currentState: JobDispatchStatusTag,
}) {}

export class JobDispatchObserved extends Domain.Event("JobDispatchObserved", {
	stationId: StationId,
	requirements: JobRequirements,
	deadlineSeconds: Schema.NullOr(PositiveSeconds),
}) {}

export class RunnerStartBound extends Domain.Event("RunnerStartBound", {
	stationId: StationId,
	poolId: RunnerPoolId,
	tier: RunnerTier,
	slotId: SlotId,
	runnerLabel: RunnerLabel,
	externalRunnerId: ExternalRunnerId,
	attempts: PositiveAttempts,
}) {}

export class JobDispatchCompleted extends Domain.Event("JobDispatchCompleted", {
	stationId: StationId,
	slotId: SlotId,
	settledMicros: NonNegativeMicros,
	conclusion: JobConclusion,
}) {}

export class JobDispatchFailed extends Domain.Event("JobDispatchFailed", {
	reason: NonEmptyReason,
}) {}

export class JobDispatchExpired extends Domain.Event("JobDispatchExpired", {
	reason: NonEmptyReason,
	stationId: Schema.NullOr(StationId),
	slotId: Schema.NullOr(SlotId),
}) {}

export class ObserveJobDispatch extends Domain.Command(
	"ObserveJobDispatch",
	{
		input: {
			aggregateId: JobDispatchId,
			stationId: StationId,
			requirements: JobRequirements,
			deadlineSeconds: Schema.NullOr(PositiveSeconds),
		},
		events: [JobDispatchObserved],
		rejects: [],
	},
	{ description: "Observe incoming CI job demand for balanced dispatch." },
) {}

export class BindRunnerStart extends Domain.Command(
	"BindRunnerStart",
	{
		input: {
			aggregateId: JobDispatchId,
			poolId: RunnerPoolId,
			tier: RunnerTier,
			slotId: SlotId,
			runnerLabel: RunnerLabel,
			externalRunnerId: ExternalRunnerId,
			attempts: PositiveAttempts,
		},
		events: [RunnerStartBound],
		rejects: [JobNotQueued, StartBindingConflict],
	},
	{
		description:
			"Bind an observed CI job immutably to its starting runner assignment.",
	},
) {}

export class CompleteJobDispatch extends Domain.Command(
	"CompleteJobDispatch",
	{
		input: {
			aggregateId: JobDispatchId,
			settledMicros: NonNegativeMicros,
			conclusion: JobConclusion,
		},
		events: [JobDispatchCompleted],
		rejects: [JobNotBound],
	},
	{
		description:
			"Record completion of a bound CI job and trigger slot release.",
	},
) {}

export class FailJobDispatch extends Domain.Command(
	"FailJobDispatch",
	{
		input: { aggregateId: JobDispatchId, reason: NonEmptyReason },
		events: [JobDispatchFailed],
		rejects: [],
	},
	{
		description: "Record dispatch failure when all runner tiers are exhausted.",
	},
) {}

export class ExpireJobDispatch extends Domain.Command(
	"ExpireJobDispatch",
	{
		input: { aggregateId: JobDispatchId, reason: NonEmptyReason },
		events: [JobDispatchExpired],
		rejects: [],
	},
	{
		description:
			"Expire a queued or bound CI job once its dispatch deadline elapses.",
	},
) {}

export const JobDispatchState = Schema.Union([
	Schema.TaggedStruct("Unobserved", {}),
	Schema.TaggedStruct("Queued", {
		stationId: StationId,
		requirements: JobRequirements,
		deadlineSeconds: Schema.NullOr(PositiveSeconds),
	}),
	Schema.TaggedStruct("Bound", {
		stationId: StationId,
		poolId: RunnerPoolId,
		tier: RunnerTier,
		slotId: SlotId,
		runnerLabel: RunnerLabel,
		externalRunnerId: ExternalRunnerId,
		attempts: PositiveAttempts,
		deadlineSeconds: Schema.NullOr(PositiveSeconds),
	}),
	Schema.TaggedStruct("Completed", {
		stationId: StationId,
		poolId: RunnerPoolId,
		tier: RunnerTier,
		slotId: SlotId,
		settledMicros: NonNegativeMicros,
		conclusion: JobConclusion,
	}),
	Schema.TaggedStruct("Failed", {
		reason: NonEmptyReason,
	}),
	Schema.TaggedStruct("Expired", {
		reason: NonEmptyReason,
	}),
]);
export type JobDispatchState = typeof JobDispatchState.Type;

export class JobDispatch extends Domain.Aggregate("JobDispatch", {
	id: JobDispatchId,
	state: JobDispatchState,
	initial: { _tag: "Unobserved" },
	keyOf: (command) => command.aggregateId,
	commands: [
		ObserveJobDispatch,
		BindRunnerStart,
		CompleteJobDispatch,
		FailJobDispatch,
		ExpireJobDispatch,
	],
	decide: {
		ObserveJobDispatch: (state, cmd) =>
			state._tag === "Unobserved"
				? [
						new JobDispatchObserved({
							stationId: cmd.stationId,
							requirements: cmd.requirements,
							deadlineSeconds: cmd.deadlineSeconds,
						}),
					]
				: [],
		BindRunnerStart: (state, cmd) => {
			if (state._tag === "Bound") {
				if (
					state.slotId === cmd.slotId &&
					state.poolId === cmd.poolId &&
					state.externalRunnerId === cmd.externalRunnerId
				) {
					return [];
				}
				return new StartBindingConflict({
					boundSlotId: state.slotId,
					boundPoolId: state.poolId,
					attemptedSlotId: cmd.slotId,
				});
			}
			if (state._tag !== "Queued") {
				return new JobNotQueued({ currentState: state._tag });
			}
			return [
				new RunnerStartBound({
					stationId: state.stationId,
					poolId: cmd.poolId,
					tier: cmd.tier,
					slotId: cmd.slotId,
					runnerLabel: cmd.runnerLabel,
					externalRunnerId: cmd.externalRunnerId,
					attempts: cmd.attempts,
				}),
			];
		},
		CompleteJobDispatch: (state, cmd) => {
			if (state._tag === "Completed") return [];
			if (state._tag !== "Bound") {
				return new JobNotBound({ currentState: state._tag });
			}
			return [
				new JobDispatchCompleted({
					stationId: state.stationId,
					slotId: state.slotId,
					settledMicros: cmd.settledMicros,
					conclusion: cmd.conclusion,
				}),
			];
		},
		FailJobDispatch: (state, cmd) =>
			state._tag === "Queued"
				? [new JobDispatchFailed({ reason: cmd.reason })]
				: [],
		ExpireJobDispatch: (state, cmd) => {
			if (state._tag === "Queued") {
				return [
					new JobDispatchExpired({
						reason: cmd.reason,
						stationId: state.stationId,
						slotId: null,
					}),
				];
			}
			if (state._tag === "Bound") {
				return [
					new JobDispatchExpired({
						reason: cmd.reason,
						stationId: state.stationId,
						slotId: state.slotId,
					}),
				];
			}
			return [];
		},
	},
	evolve: {
		JobDispatchObserved: (_state, event) => ({
			_tag: "Queued" as const,
			stationId: event.stationId,
			requirements: event.requirements,
			deadlineSeconds: event.deadlineSeconds,
		}),
		RunnerStartBound: (state, event) => ({
			_tag: "Bound" as const,
			stationId: event.stationId,
			poolId: event.poolId,
			tier: event.tier,
			slotId: event.slotId,
			runnerLabel: event.runnerLabel,
			externalRunnerId: event.externalRunnerId,
			attempts: event.attempts,
			deadlineSeconds: state._tag === "Queued" ? state.deadlineSeconds : null,
		}),
		JobDispatchCompleted: (state, event) =>
			state._tag === "Bound"
				? {
						_tag: "Completed" as const,
						stationId: event.stationId,
						poolId: state.poolId,
						tier: state.tier,
						slotId: event.slotId,
						settledMicros: event.settledMicros,
						conclusion: event.conclusion,
					}
				: state,
		JobDispatchFailed: (_state, event) => ({
			_tag: "Failed" as const,
			reason: event.reason,
		}),
		JobDispatchExpired: (_state, event) => ({
			_tag: "Expired" as const,
			reason: event.reason,
		}),
	},
}) {}
