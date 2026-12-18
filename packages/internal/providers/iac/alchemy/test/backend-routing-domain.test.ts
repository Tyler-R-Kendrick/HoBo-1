import * as Domain from "@alchemy.run/domain";
import { Story } from "@alchemy.run/domain/Story";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { describe, expect, it } from "vitest";
import {
	AbortSealedSwitch,
	BackendRouting,
	CompleteSealedSwitch,
	decodeEpochMs,
	decodeEpochNumber,
	decodeFleetMemberName,
	decodeFleetRouteDecision,
	decodeNonNegativeMs,
	decodeNonNegativeUnitPriceMicros,
	decodeNonNegativeUsage,
	decodeRoutingHysteresisMarks,
	decodeTypedFleetAllowance,
	decodeUnitFraction,
	FailoverThresholdNotReached,
	FleetAssignment,
	FleetAssignmentInitialized,
	type FleetAssignmentState,
	FleetAssignmentView,
	FleetCommandStale,
	FleetFailoverPromoted,
	FleetId,
	type FleetRouteDecision,
	FleetSwitchAborted,
	FleetSwitchAlreadyInFlight,
	FleetSwitchCompleted,
	FleetSwitchSealed,
	InitializeFleetAssignment,
	MinimumDwellNotReached,
	NonEmptyReason,
	NoSwitchInFlight,
	PromoteFailoverStandby,
	ProposeBudgetSwitch,
	routingJournal,
	SwitchTargetMatchesActive,
	SwitchUtilizationThresholdNotReached,
	type TypedFleetAllowance,
} from "../src/domain/backend-routing/index.js";

const story = Story.make(BackendRouting);

const EPOCH = (value: number) => decodeEpochMs(value);
const MS = (value: number) => decodeNonNegativeMs(value);
const UPSTASH = decodeFleetMemberName("upstash");
const TURSO = decodeFleetMemberName("turso");
const BLOB = decodeFleetMemberName("blob");
const CACHE_ROSTER = [BLOB, UPSTASH, TURSO] as const;

const DEFAULT_MARKS = decodeRoutingHysteresisMarks({
	switchAt: decodeUnitFraction(0.9),
	switchBackBelow: decodeUnitFraction(0.8),
	minDwellMs: MS(3_600_000),
	failoverAfterMs: MS(60_000),
});

describe("@hobo/iac-alchemy/domain/backend-routing BackendRouting (static invariants + BDD)", () => {
	it("builds the complete model layer and validates its definitions", async () => {
		await Effect.runPromise(story());
	});

	it("rejects flapping hysteresis marks, self-targeting routes, and invalid member names at the schema boundary", () => {
		expect(() =>
			decodeRoutingHysteresisMarks({
				switchAt: decodeUnitFraction(0.9),
				switchBackBelow: decodeUnitFraction(0.9),
				minDwellMs: MS(0),
				failoverAfterMs: MS(0),
			}),
		).toThrow();
		expect(() => decodeUnitFraction(1.5)).toThrow();
		expect(() => decodeUnitFraction(0)).toThrow();
		expect(() => decodeFleetMemberName("INVALID UPPER")).toThrow();
		expect(() => decodeFleetMemberName("redis.primary")).toThrow();
		expect(() =>
			decodeFleetRouteDecision({
				_tag: "Switch",
				active: UPSTASH,
				target: UPSTASH,
				reasons: [NonEmptyReason.make("invalid-self-switch")],
			}),
		).toThrow();

		const metered = decodeTypedFleetAllowance({
			_tag: "Metered",
			unit: "simple-operations",
			included: decodeNonNegativeUsage(0),
			meteredMicrosPerUnit: decodeNonNegativeUnitPriceMicros(0.4),
		});
		expect(metered._tag).toBe("Metered");
	});

	it("makes metered-without-price, hard-stop-with-price, target-on-keep, and target-on-active-state unrepresentable at compile time", () => {
		const checkAllowanceUnion = (allowance: TypedFleetAllowance) => {
			if (allowance._tag === "HardStop") {
				// @ts-expect-error HardStop allowance cannot carry a metered price
				const impossiblePrice = allowance.meteredMicrosPerUnit;
				return impossiblePrice;
			}
			if (allowance._tag === "Metered") {
				const requiredPrice: number = allowance.meteredMicrosPerUnit;
				return requiredPrice;
			}
			return allowance.included;
		};

		const checkRouteUnion = (route: FleetRouteDecision) => {
			if (route._tag === "Keep") {
				// @ts-expect-error Keep decision cannot carry a switch target
				const impossibleTarget = route.target;
				return impossibleTarget;
			}
			if (route._tag === "Switch") {
				// @ts-expect-error Planned Switch cannot carry a failover lossWindowMs
				const impossibleLoss = route.lossWindowMs;
				return { target: route.target, impossibleLoss };
			}
			return route;
		};

		const checkStateUnion = (state: FleetAssignmentState) => {
			if (state._tag === "Active") {
				// @ts-expect-error Active fleet cannot carry an in-flight switch target
				const impossibleTarget = state.target;
				return impossibleTarget;
			}
			return state;
		};

		expect(checkAllowanceUnion).toBeDefined();
		expect(checkRouteUnion).toBeDefined();
		expect(checkStateUnion).toBeDefined();
	});

	it("enforces dwell on preference moves, allows immediate exhaustion switches, guards sealed transitions, and enforces failover threshold", async () => {
		const fleetId = FleetId.make("cache-fleet-prod");
		const fleet = FleetAssignment.ref(fleetId);
		const prefReason = NonEmptyReason.make("preferred-free");
		const capReason = NonEmptyReason.make("target below budget cap");
		const exhaustReason = NonEmptyReason.make("commands projected 90%");
		const abortReason = NonEmptyReason.make("copy-replica-timeout");
		const downReason = NonEmptyReason.make("writer-unreachable");

		await Effect.runPromise(
			story(
				Story.when(
					new InitializeFleetAssignment({
						aggregateId: fleet.id,
						active: BLOB,
						members: [...CACHE_ROSTER],
						marks: DEFAULT_MARKS,
						nowMs: EPOCH(1_000),
					}),
				),
				Story.then(
					fleet,
					new FleetAssignmentInitialized({
						active: BLOB,
						members: [...CACHE_ROSTER],
						marks: DEFAULT_MARKS,
						epoch: decodeEpochNumber(1),
						decidedAtMs: EPOCH(1_000),
					}),
				),
				Story.when(
					new CompleteSealedSwitch({
						expectedVersion: decodeEpochNumber(1),
						aggregateId: fleet.id,
						completedAtMs: EPOCH(2_000),
					}),
				),
				Story.rejected(new NoSwitchInFlight({ fleetId })),
				Story.when(
					new ProposeBudgetSwitch({
						expectedVersion: decodeEpochNumber(1),
						aggregateId: fleet.id,
						target: BLOB,
						cause: "preference",
						reason: prefReason,
						observedUtilization: null,
						nowMs: EPOCH(5_000_000),
					}),
				),
				Story.rejected(new SwitchTargetMatchesActive({ member: BLOB })),
				Story.when(
					new ProposeBudgetSwitch({
						expectedVersion: decodeEpochNumber(1),
						aggregateId: fleet.id,
						target: UPSTASH,
						cause: "preference",
						reason: prefReason,
						observedUtilization: null,
						nowMs: EPOCH(61_000),
					}),
				),
				Story.rejected(
					new MinimumDwellNotReached({
						nextAllowedAtMs: EPOCH(3_601_000),
						nowMs: EPOCH(61_000),
					}),
				),
				Story.when(
					new ProposeBudgetSwitch({
						expectedVersion: decodeEpochNumber(1),
						aggregateId: fleet.id,
						target: UPSTASH,
						cause: "exhaustion",
						reason: exhaustReason,
						observedUtilization: decodeUnitFraction(0.95),
						nowMs: EPOCH(62_000),
					}),
				),
				Story.then(
					fleet,
					new FleetSwitchSealed({
						from: BLOB,
						target: UPSTASH,
						cause: "exhaustion",
						reason: exhaustReason,
						sealedAtMs: EPOCH(62_000),
					}),
				),
				Story.when(
					new ProposeBudgetSwitch({
						expectedVersion: decodeEpochNumber(2),
						aggregateId: fleet.id,
						target: TURSO,
						cause: "exhaustion",
						reason: exhaustReason,
						observedUtilization: null,
						nowMs: EPOCH(63_000),
					}),
				),
				Story.rejected(
					new FleetSwitchAlreadyInFlight({ active: BLOB, target: UPSTASH }),
				),
				Story.when(
					new AbortSealedSwitch({
						expectedVersion: decodeEpochNumber(2),
						aggregateId: fleet.id,
						reason: abortReason,
					}),
				),
				Story.then(
					fleet,
					new FleetSwitchAborted({
						active: BLOB,
						abortedTarget: UPSTASH,
						reason: abortReason,
					}),
				),
				Story.when(
					new ProposeBudgetSwitch({
						expectedVersion: decodeEpochNumber(3),
						aggregateId: fleet.id,
						target: UPSTASH,
						cause: "budget-cap",
						reason: capReason,
						observedUtilization: decodeUnitFraction(0.85),
						nowMs: EPOCH(62_500),
					}),
				),
				Story.rejected(
					new SwitchUtilizationThresholdNotReached({
						observedUtilization: decodeUnitFraction(0.85),
						requiredUtilization: DEFAULT_MARKS.switchBackBelow,
					}),
				),
				Story.when(
					new ProposeBudgetSwitch({
						expectedVersion: decodeEpochNumber(3),
						aggregateId: fleet.id,
						target: UPSTASH,
						cause: "budget-cap",
						reason: capReason,
						observedUtilization: decodeUnitFraction(0.75),
						nowMs: EPOCH(62_600),
					}),
				),
				Story.then(
					fleet,
					new FleetSwitchSealed({
						from: BLOB,
						target: UPSTASH,
						cause: "budget-cap",
						reason: capReason,
						sealedAtMs: EPOCH(62_600),
					}),
				),
				Story.when(
					new AbortSealedSwitch({
						expectedVersion: decodeEpochNumber(4),
						aggregateId: fleet.id,
						reason: abortReason,
					}),
				),
				Story.then(
					fleet,
					new FleetSwitchAborted({
						active: BLOB,
						abortedTarget: UPSTASH,
						reason: abortReason,
					}),
				),
				Story.when(
					new ProposeBudgetSwitch({
						expectedVersion: decodeEpochNumber(5),
						aggregateId: fleet.id,
						target: UPSTASH,
						cause: "preference",
						reason: prefReason,
						observedUtilization: null,
						nowMs: EPOCH(4_000_000),
					}),
				),
				Story.then(
					fleet,
					new FleetSwitchSealed({
						from: BLOB,
						target: UPSTASH,
						cause: "preference",
						reason: prefReason,
						sealedAtMs: EPOCH(4_000_000),
					}),
				),
				Story.when(
					new AbortSealedSwitch({
						aggregateId: fleet.id,
						expectedVersion: decodeEpochNumber(4),
						reason: abortReason,
					}),
				),
				Story.rejected(new FleetCommandStale({ fleetId })),
				Story.when(
					new CompleteSealedSwitch({
						aggregateId: fleet.id,
						expectedVersion: decodeEpochNumber(6),
						completedAtMs: EPOCH(3_999_999),
					}),
				),
				Story.rejected(new FleetCommandStale({ fleetId })),
				Story.when(
					new CompleteSealedSwitch({
						expectedVersion: decodeEpochNumber(6),
						aggregateId: fleet.id,
						completedAtMs: EPOCH(4_005_000),
					}),
				),
				Story.then(
					fleet,
					new FleetSwitchCompleted({
						previousActive: BLOB,
						active: UPSTASH,
						epoch: decodeEpochNumber(2),
						completedAtMs: EPOCH(4_005_000),
					}),
				),
				Story.when(
					new PromoteFailoverStandby({
						expectedVersion: decodeEpochNumber(7),
						aggregateId: fleet.id,
						target: TURSO,
						failingForMs: MS(10_000),
						lossWindowMs: MS(5_000),
						reason: downReason,
						nowMs: EPOCH(4_015_000),
					}),
				),
				Story.rejected(
					new FailoverThresholdNotReached({
						failingForMs: MS(10_000),
						failoverAfterMs: MS(60_000),
					}),
				),
				Story.when(
					new PromoteFailoverStandby({
						expectedVersion: decodeEpochNumber(7),
						aggregateId: fleet.id,
						target: TURSO,
						failingForMs: MS(120_000),
						lossWindowMs: MS(5_000),
						reason: downReason,
						nowMs: EPOCH(4_125_000),
					}),
				),
				Story.then(
					fleet,
					new FleetFailoverPromoted({
						failedMember: UPSTASH,
						active: TURSO,
						epoch: decodeEpochNumber(3),
						lossWindowMs: MS(5_000),
						reason: downReason,
						promotedAtMs: EPOCH(4_125_000),
					}),
				),
				Story.view(FleetAssignmentView, fleet, {
					_tag: "Active",
					epoch: decodeEpochNumber(3),
					active: TURSO,
					decidedAtMs: EPOCH(4_125_000),
				}),
			),
		);
	});
});

import {
	HoldRoute,
	ObservationSecond,
	ReserveRoute,
	RouteApplied,
	RouteReserved,
	RoutingEvidence,
	RoutingSignal,
	RoutingSignals,
	SettleRoute,
	SignalRefused,
} from "../src/domain/backend-routing/index.js";

const signals = Story.make(RoutingSignals);

it("validates the routing signal model layer", async () => {
	await Effect.runPromise(signals());
});

it("replays a reserved network action and only settles matching evidence", async () => {
	const aggregateId = FleetId.make("routing");
	const ref = RoutingSignal.ref(aggregateId);
	const revision = decodeEpochNumber(2);
	const evidence = RoutingEvidence.make("baseline");
	const observed = ObservationSecond.make(60);
	const ticket = { revision, observed, evidence };
	await Effect.runPromise(
		signals(
			Story.when(new ReserveRoute({ aggregateId, ...ticket })),
			Story.then(ref, new RouteReserved(ticket)),
			Story.when(
				new HoldRoute({
					aggregateId,
					revision: decodeEpochNumber(3),
					observed,
				}),
			),
			Story.rejected(new SignalRefused({ revision: decodeEpochNumber(3) })),
			Story.when(
				new SettleRoute({
					aggregateId,
					revision,
					evidence: RoutingEvidence.make("other"),
					success: true,
				}),
			),
			Story.rejected(new SignalRefused({ revision })),
			Story.when(
				new SettleRoute({ aggregateId, revision, evidence, success: true }),
			),
			Story.then(ref, new RouteApplied(ticket)),
			Story.when(new ReserveRoute({ aggregateId, ...ticket })),
			Story.rejected(new SignalRefused({ revision })),
		),
	);
});

it("serializes competing engine reservations against a shared host", async () => {
	await Effect.runPromise(
		Effect.gen(function* () {
			const bind = yield* routingJournal;
			const send = bind("workers");
			const reserve = {
				kind: "reserve",
				observed: 60,
				revision: 1,
				evidence: "west",
			} as const;
			yield* Effect.promise(async () => {
				const outcomes = await Promise.allSettled([
					send(reserve),
					bind("workers")(reserve),
				]);
				expect(outcomes.filter((r) => r.status === "fulfilled")).toHaveLength(
					1,
				);
				await send({
					kind: "settle",
					revision: 1,
					evidence: "west",
					success: false,
				});
				await send({ kind: "hold", observed: 61, revision: 2 });
			});
		}).pipe(
			Effect.scoped,
			Effect.provide(
				RoutingSignals.layer(Layer.empty).pipe(Layer.provide(Domain.InMemory)),
			),
		),
	);
});
