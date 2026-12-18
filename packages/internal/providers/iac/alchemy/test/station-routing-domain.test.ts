import { Story } from "@alchemy.run/domain/Story";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import {
	BudgetMigrationProposed,
	CloudBackendId,
	type CloudBackendTarget,
	CutoverCompleted,
	CutoverCooldownActive,
	CutoverFlipLimitExceeded,
	CutoverPreconditionRefused,
	CutoverRampAdvanced,
	CutoverReconciliationRequired,
	CutoverReconciliationResolved,
	CutoverRolledBack,
	CutoverTtlLowered,
	decodeEpochMs,
	decodeLoweredTtlEvidence,
	decodeNonNegativeCount,
	decodeNonNegativeMs,
	decodeNonNegativeSeconds,
	decodePositiveSwapLimit,
	decodeProgressiveRampPlan,
	decodeRampWeightPercent,
	decodeTtlSeconds,
	ExecuteProgressiveCutover,
	FlagCutoverReconciliation,
	NonEmptyReason,
	ProposeBudgetMigration,
	RegisterTrafficIncumbent,
	ResolveTrafficCutoverReconciliation,
	RollbackTrafficCutover,
	RoutingMutationAmbiguous,
	StationRouting,
	StationRoutingHandlers,
	TrafficIncumbentRegistered,
	TrafficRoute,
	TrafficRouteId,
	type TrafficRouteState,
	TrafficRoutingBackend,
	TrafficRoutingView,
} from "../src/domain/stations/index.js";

const story = Story.make(StationRouting, {
	layer: StationRoutingHandlers,
	stub: [TrafficRoutingBackend],
});

const INCUMBENT_TARGET: CloudBackendTarget = {
	provider: "garage",
	backendId: CloudBackendId.make("garage-west"),
};

const CHALLENGER_TARGET: CloudBackendTarget = {
	provider: "@coop/edge",
	backendId: CloudBackendId.make("cooperative-east"),
};

const TTL_300 = decodeTtlSeconds(300);
const TTL_30 = decodeTtlSeconds(30);
const WEIGHT_10 = decodeRampWeightPercent(10);
const WEIGHT_50 = decodeRampWeightPercent(50);
const WEIGHT_100 = decodeRampWeightPercent(100);

describe("@hobo/iac-alchemy/domain/stations StationRouting (static invariants + BDD)", () => {
	it("builds the complete model layer and validates its definitions", async () => {
		await Effect.runPromise(story());
	});

	it("rejects illegal TTLs, weights, swap limits, ramp plans, and TTL evidence at the schema boundary", () => {
		expect(() => decodeTtlSeconds(4)).toThrow();
		expect(() => decodeRampWeightPercent(-1)).toThrow();
		expect(() => decodeRampWeightPercent(101)).toThrow();
		expect(() =>
			decodeProgressiveRampPlan([decodeRampWeightPercent(0), WEIGHT_100]),
		).toThrow();
		expect(() => decodePositiveSwapLimit(0)).toThrow();
		expect(() => decodeNonNegativeMs(-1)).toThrow();
		expect(() =>
			decodeProgressiveRampPlan([WEIGHT_50, WEIGHT_10, WEIGHT_100]),
		).toThrow();
		expect(() => decodeProgressiveRampPlan([WEIGHT_10, WEIGHT_50])).toThrow();
		expect(() =>
			decodeLoweredTtlEvidence({
				previousTtlSeconds: TTL_300,
				loweredTtlSeconds: decodeTtlSeconds(200),
				waitedSeconds: decodeNonNegativeSeconds(300),
			}),
		).toThrow();
		expect(() =>
			decodeLoweredTtlEvidence({
				previousTtlSeconds: TTL_300,
				loweredTtlSeconds: TTL_300,
				waitedSeconds: decodeNonNegativeSeconds(300),
			}),
		).toThrow();
		expect(() =>
			decodeLoweredTtlEvidence({
				previousTtlSeconds: TTL_300,
				loweredTtlSeconds: TTL_30,
				waitedSeconds: decodeNonNegativeSeconds(120),
			}),
		).toThrow();
		expect(
			decodeLoweredTtlEvidence({
				previousTtlSeconds: TTL_300,
				loweredTtlSeconds: TTL_30,
				waitedSeconds: decodeNonNegativeSeconds(300),
			}),
		).toEqual({
			previousTtlSeconds: 300,
			loweredTtlSeconds: 30,
			waitedSeconds: 300,
		});
	});

	it("prevents unbranded primitives, cross-brand IDs, and impossible state fields at compile time", () => {
		const compileTimeChecks = (state: TrafficRouteState) => {
			if (state._tag === "Steady") {
				const incumbent: CloudBackendTarget = state.incumbent;
				// @ts-expect-error Steady state cannot carry a challenger
				const impossibleChallenger = state.challenger;
				return { incumbent, impossibleChallenger };
			}
			if (state._tag === "Unregistered") {
				// @ts-expect-error Unregistered state cannot carry an incumbent
				const impossibleIncumbent = state.incumbent;
				return { impossibleIncumbent };
			}
			return state;
		};

		const rejectRawPrimitives = () => {
			new RegisterTrafficIncumbent({
				aggregateId: TrafficRouteId.make("route-1"),
				incumbent: {
					provider: "garage",
					// @ts-expect-error TrafficRouteId is nominally distinct from CloudBackendId
					backendId: TrafficRouteId.make("route-1"),
				},
				// @ts-expect-error raw number is not a branded TtlSeconds
				ttlSeconds: 300,
				policy: {
					cooldownMs: decodeNonNegativeMs(0),
					rollbackCooldownMs: decodeNonNegativeMs(0),
					flipWindowMs: decodeNonNegativeMs(86_400_000),
					maxSwapsPerWindow: decodePositiveSwapLimit(1),
				},
			});
		};

		expect(compileTimeChecks).toBeDefined();
		expect(rejectRawPrimitives).toBeDefined();
	});

	it("progressively migrates between independently supplied providers and enforces target distinction, cooldown, and flip limit", async () => {
		const routeId = TrafficRouteId.make("route-ci-relay");
		const route = TrafficRoute.ref(routeId);
		const policy = {
			cooldownMs: decodeNonNegativeMs(60_000),
			rollbackCooldownMs: decodeNonNegativeMs(60_000),
			flipWindowMs: decodeNonNegativeMs(86_400_000),
			maxSwapsPerWindow: decodePositiveSwapLimit(1),
		};
		const budgetReason = NonEmptyReason.make("incumbent-credits-exhausted");
		const healthy10 = NonEmptyReason.make("p99 18ms, 0% 5xx");
		const healthy50 = NonEmptyReason.make("p99 20ms, 0% 5xx");
		const healthy100 = NonEmptyReason.make("p99 21ms, 0% 5xx");

		await Effect.runPromise(
			story(
				Story.when(
					new RegisterTrafficIncumbent({
						aggregateId: route.id,
						incumbent: INCUMBENT_TARGET,
						ttlSeconds: TTL_300,
						policy,
					}),
				),
				Story.then(
					route,
					new TrafficIncumbentRegistered({
						incumbent: INCUMBENT_TARGET,
						ttlSeconds: TTL_300,
						policy,
					}),
				),
				Story.when(
					new ProposeBudgetMigration({
						aggregateId: route.id,
						to: INCUMBENT_TARGET,
						reason: NonEmptyReason.make("noop-same-target"),
						nowMs: decodeEpochMs(500),
						preconditionsMet: true,
					}),
				),
				Story.rejected(
					new CutoverPreconditionRefused({
						reason: "target-matches-incumbent",
					}),
				),
				Story.when(
					new ProposeBudgetMigration({
						aggregateId: route.id,
						to: CHALLENGER_TARGET,
						reason: budgetReason,
						nowMs: decodeEpochMs(1_000),
						preconditionsMet: true,
					}),
				),
				Story.then(
					route,
					new BudgetMigrationProposed({
						from: INCUMBENT_TARGET,
						to: CHALLENGER_TARGET,
						reason: budgetReason,
						proposedAtMs: decodeEpochMs(1_000),
						swapsInWindow: decodeNonNegativeCount(0),
						previousTtlSeconds: TTL_300,
					}),
				),
				Story.call(TrafficRoutingBackend.lowerTtl, {
					routeId,
					ttlSeconds: TTL_30,
					previousTtlSeconds: TTL_300,
				}),
				Story.succeed(TrafficRoutingBackend.lowerTtl, {
					appliedTtlSeconds: TTL_30,
					waitedSeconds: 300,
				}),
				Story.then(route, new CutoverTtlLowered({ ttlSeconds: TTL_30 })),
				Story.call(TrafficRoutingBackend.applyWeight, {
					routeId,
					to: CHALLENGER_TARGET,
					weightPercent: WEIGHT_10,
				}),
				Story.succeed(TrafficRoutingBackend.applyWeight, {
					appliedWeightPercent: WEIGHT_10,
				}),
				Story.then(
					route,
					new CutoverRampAdvanced({
						targetWeightPercent: WEIGHT_10,
						to: CHALLENGER_TARGET,
					}),
				),
				Story.call(TrafficRoutingBackend.observeHealth, {
					routeId,
					to: CHALLENGER_TARGET,
					weightPercent: WEIGHT_10,
				}),
				Story.succeed(TrafficRoutingBackend.observeHealth, {
					healthy: true,
					observedAtMs: decodeEpochMs(305_000),
					summary: healthy10,
				}),
				Story.call(TrafficRoutingBackend.applyWeight, {
					routeId,
					to: CHALLENGER_TARGET,
					weightPercent: WEIGHT_50,
				}),
				Story.succeed(TrafficRoutingBackend.applyWeight, {
					appliedWeightPercent: WEIGHT_50,
				}),
				Story.then(
					route,
					new CutoverRampAdvanced({
						targetWeightPercent: WEIGHT_50,
						to: CHALLENGER_TARGET,
					}),
				),
				Story.call(TrafficRoutingBackend.observeHealth, {
					routeId,
					to: CHALLENGER_TARGET,
					weightPercent: WEIGHT_50,
				}),
				Story.succeed(TrafficRoutingBackend.observeHealth, {
					healthy: true,
					observedAtMs: decodeEpochMs(305_000),
					summary: healthy50,
				}),
				Story.call(TrafficRoutingBackend.applyWeight, {
					routeId,
					to: CHALLENGER_TARGET,
					weightPercent: WEIGHT_100,
				}),
				Story.succeed(TrafficRoutingBackend.applyWeight, {
					appliedWeightPercent: WEIGHT_100,
				}),
				Story.then(
					route,
					new CutoverRampAdvanced({
						targetWeightPercent: WEIGHT_100,
						to: CHALLENGER_TARGET,
					}),
				),
				Story.call(TrafficRoutingBackend.observeHealth, {
					routeId,
					to: CHALLENGER_TARGET,
					weightPercent: WEIGHT_100,
				}),
				Story.succeed(TrafficRoutingBackend.observeHealth, {
					healthy: true,
					observedAtMs: decodeEpochMs(305_000),
					summary: healthy100,
				}),
				Story.then(
					route,
					new CutoverCompleted({
						incumbent: CHALLENGER_TARGET,
						completedAtMs: decodeEpochMs(305_000),
						swapsInWindow: decodeNonNegativeCount(1),
					}),
				),
				Story.view(TrafficRoutingView, route, {
					_tag: "Steady",
					incumbent: CHALLENGER_TARGET,
					ttlSeconds: TTL_30,
					swapsCompleted: decodeNonNegativeCount(1),
				}),
				Story.when(
					new ProposeBudgetMigration({
						aggregateId: route.id,
						to: INCUMBENT_TARGET,
						reason: NonEmptyReason.make("too-soon-flipback"),
						nowMs: decodeEpochMs(310_000),
						preconditionsMet: true,
					}),
				),
				Story.rejected(
					new CutoverCooldownActive({
						nextAllowedAtMs: decodeEpochMs(365_000),
						nowMs: decodeEpochMs(310_000),
					}),
				),
				Story.when(
					new ProposeBudgetMigration({
						aggregateId: route.id,
						to: INCUMBENT_TARGET,
						reason: NonEmptyReason.make("past-cooldown-but-at-flip-limit"),
						nowMs: decodeEpochMs(370_000),
						preconditionsMet: true,
					}),
				),
				Story.rejected(
					new CutoverFlipLimitExceeded({
						swapsInWindow: decodeNonNegativeCount(1),
						maxSwapsPerWindow: decodePositiveSwapLimit(1),
					}),
				),
			),
		);
	});

	it("rolls back on unhealthy probe and blocks new migrations after ambiguous noRollback failure", async () => {
		const rollbackRouteId = TrafficRouteId.make("route-rollback");
		const rollbackRoute = TrafficRoute.ref(rollbackRouteId);
		const reconcileRouteId = TrafficRouteId.make("route-reconcile");
		const reconcileRoute = TrafficRoute.ref(reconcileRouteId);
		const policy = {
			cooldownMs: decodeNonNegativeMs(0),
			rollbackCooldownMs: decodeNonNegativeMs(30_000),
			flipWindowMs: decodeNonNegativeMs(86_400_000),
			maxSwapsPerWindow: decodePositiveSwapLimit(4),
		};
		const canaryFailure = NonEmptyReason.make("5xx spike on canary");
		const ambiguousFailure = NonEmptyReason.make(
			"dns-provider-timeout-outcome-unknown",
		);
		const replenishReason = NonEmptyReason.make(
			"incumbent-credits-replenished",
		);
		const shiftReason = NonEmptyReason.make("budget-shift");

		await Effect.runPromise(
			story(
				Story.when(
					new RegisterTrafficIncumbent({
						aggregateId: rollbackRoute.id,
						incumbent: CHALLENGER_TARGET,
						ttlSeconds: TTL_300,
						policy,
					}),
				),
				Story.then(
					rollbackRoute,
					new TrafficIncumbentRegistered({
						incumbent: CHALLENGER_TARGET,
						ttlSeconds: TTL_300,
						policy,
					}),
				),
				Story.when(
					new ProposeBudgetMigration({
						aggregateId: rollbackRoute.id,
						to: INCUMBENT_TARGET,
						reason: replenishReason,
						nowMs: decodeEpochMs(1_000),
						preconditionsMet: true,
					}),
				),
				Story.then(
					rollbackRoute,
					new BudgetMigrationProposed({
						from: CHALLENGER_TARGET,
						to: INCUMBENT_TARGET,
						reason: replenishReason,
						proposedAtMs: decodeEpochMs(1_000),
						swapsInWindow: decodeNonNegativeCount(0),
						previousTtlSeconds: TTL_300,
					}),
				),
				Story.call(TrafficRoutingBackend.lowerTtl, {
					routeId: rollbackRouteId,
					ttlSeconds: TTL_30,
					previousTtlSeconds: TTL_300,
				}),
				Story.succeed(TrafficRoutingBackend.lowerTtl, {
					appliedTtlSeconds: TTL_30,
					waitedSeconds: 300,
				}),
				Story.then(
					rollbackRoute,
					new CutoverTtlLowered({ ttlSeconds: TTL_30 }),
				),
				Story.call(TrafficRoutingBackend.applyWeight, {
					routeId: rollbackRouteId,
					to: INCUMBENT_TARGET,
					weightPercent: WEIGHT_10,
				}),
				Story.succeed(TrafficRoutingBackend.applyWeight, {
					appliedWeightPercent: WEIGHT_10,
				}),
				Story.then(
					rollbackRoute,
					new CutoverRampAdvanced({
						targetWeightPercent: WEIGHT_10,
						to: INCUMBENT_TARGET,
					}),
				),
				Story.call(TrafficRoutingBackend.observeHealth, {
					routeId: rollbackRouteId,
					to: INCUMBENT_TARGET,
					weightPercent: WEIGHT_10,
				}),
				Story.succeed(TrafficRoutingBackend.observeHealth, {
					healthy: false,
					observedAtMs: decodeEpochMs(305_000),
					summary: canaryFailure,
				}),
				Story.call(TrafficRoutingBackend.restoreIncumbent, {
					routeId: rollbackRouteId,
					reason: canaryFailure,
				}),
				Story.succeed(TrafficRoutingBackend.restoreIncumbent, {
					restored: true,
				}),
				Story.call(TrafficRoutingBackend.restoreTtl, {
					routeId: rollbackRouteId,
					ttlSeconds: TTL_300,
				}),
				Story.succeed(TrafficRoutingBackend.restoreTtl, {
					restoredAtMs: decodeEpochMs(305_000),
					appliedTtlSeconds: TTL_300,
				}),
				Story.then(
					rollbackRoute,
					new CutoverRolledBack({
						restored: CHALLENGER_TARGET,
						reason: canaryFailure,
						rolledBackAtMs: decodeEpochMs(305_000),
						restoredTtlSeconds: TTL_300,
					}),
				),
				Story.view(TrafficRoutingView, rollbackRoute, {
					_tag: "RolledBack",
					incumbent: CHALLENGER_TARGET,
					ttlSeconds: TTL_300,
					reason: canaryFailure,
				}),
				Story.when(
					new RegisterTrafficIncumbent({
						aggregateId: reconcileRoute.id,
						incumbent: INCUMBENT_TARGET,
						ttlSeconds: TTL_300,
						policy,
					}),
				),
				Story.then(
					reconcileRoute,
					new TrafficIncumbentRegistered({
						incumbent: INCUMBENT_TARGET,
						ttlSeconds: TTL_300,
						policy,
					}),
				),
				Story.when(
					new ProposeBudgetMigration({
						aggregateId: reconcileRoute.id,
						to: CHALLENGER_TARGET,
						reason: shiftReason,
						nowMs: decodeEpochMs(3_000),
						preconditionsMet: true,
					}),
				),
				Story.then(
					reconcileRoute,
					new BudgetMigrationProposed({
						from: INCUMBENT_TARGET,
						to: CHALLENGER_TARGET,
						reason: shiftReason,
						proposedAtMs: decodeEpochMs(3_000),
						swapsInWindow: decodeNonNegativeCount(0),
						previousTtlSeconds: TTL_300,
					}),
				),
				Story.call(TrafficRoutingBackend.lowerTtl, {
					routeId: reconcileRouteId,
					ttlSeconds: TTL_30,
					previousTtlSeconds: TTL_300,
				}),
				Story.fail(
					TrafficRoutingBackend.lowerTtl,
					new RoutingMutationAmbiguous({
						reason: ambiguousFailure,
					}),
				),
				Story.then(
					reconcileRoute,
					new CutoverReconciliationRequired({
						reason: ambiguousFailure,
					}),
				),
				Story.view(TrafficRoutingView, reconcileRoute, {
					_tag: "ReconciliationRequired",
					reason: ambiguousFailure,
				}),
				Story.when(
					new ProposeBudgetMigration({
						aggregateId: reconcileRoute.id,
						to: CHALLENGER_TARGET,
						reason: shiftReason,
						nowMs: decodeEpochMs(5_000),
						preconditionsMet: true,
					}),
				),
				Story.rejected(
					new CutoverPreconditionRefused({
						reason: "reconciliation-pending",
					}),
				),
				Story.when(
					new RegisterTrafficIncumbent({
						aggregateId: reconcileRoute.id,
						incumbent: INCUMBENT_TARGET,
						ttlSeconds: TTL_300,
						policy,
					}),
				),
				Story.rejected(
					new CutoverPreconditionRefused({
						reason: "reconciliation-pending",
					}),
				),
			),
		);
	});

	it.each([
		"ttl-not-lowered",
		"lowered-ttl-mismatch",
		"weight-mismatch",
		"restored-ttl-mismatch",
		"invalid-health-time",
		"invalid-restore-time",
		"dns-restore-timeout",
	])("requires reconciliation on %s", async (failure) => {
		const routeId = TrafficRouteId.make("route-failed-restore");
		const route = TrafficRoute.ref(routeId);
		const policy = {
			cooldownMs: decodeNonNegativeMs(0),
			rollbackCooldownMs: decodeNonNegativeMs(30_000),
			flipWindowMs: decodeNonNegativeMs(86_400_000),
			maxSwapsPerWindow: decodePositiveSwapLimit(4),
		};
		const canaryFailure = NonEmptyReason.make("canary-5xx-burst");
		const restoreFailure = NonEmptyReason.make(failure);
		const shiftReason = NonEmptyReason.make("budget-shift");

		const lower = [
			Story.when(
				new RegisterTrafficIncumbent({
					aggregateId: route.id,
					incumbent: INCUMBENT_TARGET,
					ttlSeconds: TTL_300,
					policy,
				}),
			),
			Story.then(
				route,
				new TrafficIncumbentRegistered({
					incumbent: INCUMBENT_TARGET,
					ttlSeconds: TTL_300,
					policy,
				}),
			),
			Story.when(
				new ProposeBudgetMigration({
					aggregateId: route.id,
					to: CHALLENGER_TARGET,
					reason: shiftReason,
					nowMs: decodeEpochMs(1_000),
					preconditionsMet: true,
				}),
			),
			Story.then(
				route,
				new BudgetMigrationProposed({
					from: INCUMBENT_TARGET,
					to: CHALLENGER_TARGET,
					reason: shiftReason,
					proposedAtMs: decodeEpochMs(1_000),
					swapsInWindow: decodeNonNegativeCount(0),
					previousTtlSeconds: TTL_300,
				}),
			),
			Story.call(TrafficRoutingBackend.lowerTtl, {
				routeId,
				ttlSeconds: TTL_30,
				previousTtlSeconds: TTL_300,
			}),
		];
		const apply = [
			Story.succeed(TrafficRoutingBackend.lowerTtl, {
				appliedTtlSeconds: TTL_30,
				waitedSeconds: 300,
			}),
			Story.then(route, new CutoverTtlLowered({ ttlSeconds: TTL_30 })),
			Story.call(TrafficRoutingBackend.applyWeight, {
				routeId,
				to: CHALLENGER_TARGET,
				weightPercent: WEIGHT_10,
			}),
		];
		const probe = [
			Story.succeed(TrafficRoutingBackend.applyWeight, {
				appliedWeightPercent: WEIGHT_10,
			}),
			Story.then(
				route,
				new CutoverRampAdvanced({
					targetWeightPercent: WEIGHT_10,
					to: CHALLENGER_TARGET,
				}),
			),
			Story.call(TrafficRoutingBackend.observeHealth, {
				routeId,
				to: CHALLENGER_TARGET,
				weightPercent: WEIGHT_10,
			}),
		];
		const restore = [
			...probe,
			Story.succeed(TrafficRoutingBackend.observeHealth, {
				healthy: false,
				observedAtMs: decodeEpochMs(305_000),
				summary: canaryFailure,
			}),
			Story.call(TrafficRoutingBackend.restoreIncumbent, {
				routeId,
				reason: canaryFailure,
			}),
		];
		function evidence() {
			switch (failure) {
				case "lowered-ttl-mismatch":
				case "ttl-not-lowered":
					return [
						...lower,
						Story.succeed(TrafficRoutingBackend.lowerTtl, {
							appliedTtlSeconds:
								failure === "lowered-ttl-mismatch"
									? decodeTtlSeconds(200)
									: TTL_300,
							waitedSeconds: 300,
						}),
					];
				case "weight-mismatch":
					return [
						...lower,
						...apply,
						Story.succeed(TrafficRoutingBackend.applyWeight, {
							appliedWeightPercent: WEIGHT_50,
						}),
					];
				case "invalid-health-time":
					return [
						...lower,
						...apply,
						...probe,
						Story.succeed(TrafficRoutingBackend.observeHealth, {
							healthy: true,
							observedAtMs: decodeEpochMs(300_999),
							summary: canaryFailure,
						}),
					];
				case "invalid-restore-time":
				case "restored-ttl-mismatch":
					return [
						...lower,
						...apply,
						...restore,
						Story.succeed(TrafficRoutingBackend.restoreIncumbent, {
							restored: true,
						}),
						Story.call(TrafficRoutingBackend.restoreTtl, {
							routeId,
							ttlSeconds: TTL_300,
						}),
						Story.succeed(TrafficRoutingBackend.restoreTtl, {
							restoredAtMs: decodeEpochMs(
								failure === "invalid-restore-time" ? 304_999 : 305_000,
							),
							appliedTtlSeconds:
								failure === "invalid-restore-time" ? TTL_300 : TTL_30,
						}),
					];
				default:
					return [
						...lower,
						...apply,
						...restore,
						Story.fail(
							TrafficRoutingBackend.restoreIncumbent,
							new RoutingMutationAmbiguous({ reason: restoreFailure }),
						),
					];
			}
		}
		await Effect.runPromise(
			story(
				...evidence(),
				Story.then(
					route,
					new CutoverReconciliationRequired({ reason: restoreFailure }),
				),
				Story.view(TrafficRoutingView, route, {
					_tag: "ReconciliationRequired",
					reason: restoreFailure,
				}),
			),
		);
	});

	it("refuses a migration before calling DNS at the minimum TTL", async () => {
		const route = TrafficRoute.ref(TrafficRouteId.make("route-ttl-floor"));
		const registration = {
			incumbent: INCUMBENT_TARGET,
			ttlSeconds: decodeTtlSeconds(5),
			policy: {
				cooldownMs: decodeNonNegativeMs(0),
				rollbackCooldownMs: decodeNonNegativeMs(0),
				flipWindowMs: decodeNonNegativeMs(1000),
				maxSwapsPerWindow: decodePositiveSwapLimit(1),
			},
		};
		await Effect.runPromise(
			story(
				Story.when(
					new RegisterTrafficIncumbent({
						aggregateId: route.id,
						...registration,
					}),
				),
				Story.then(route, new TrafficIncumbentRegistered(registration)),
				Story.when(
					new ProposeBudgetMigration({
						aggregateId: route.id,
						to: CHALLENGER_TARGET,
						reason: NonEmptyReason.make("ttl-floor"),
						nowMs: decodeEpochMs(1000),
						preconditionsMet: true,
					}),
				),
				Story.rejected(
					new CutoverPreconditionRefused({ reason: "ttl-not-lowered" }),
				),
			),
		);
	});

	it("decays flip-window swap counts after the window elapses", async () => {
		const routeId = TrafficRouteId.make("route-flip-decay");
		const route = TrafficRoute.ref(routeId);
		const policy = {
			cooldownMs: decodeNonNegativeMs(0),
			rollbackCooldownMs: decodeNonNegativeMs(0),
			flipWindowMs: decodeNonNegativeMs(1_000),
			maxSwapsPerWindow: decodePositiveSwapLimit(1),
		};
		const shiftReason = NonEmptyReason.make("budget-shift");

		await Effect.runPromise(
			story(
				Story.when(
					new RegisterTrafficIncumbent({
						aggregateId: route.id,
						incumbent: INCUMBENT_TARGET,
						ttlSeconds: TTL_300,
						policy,
					}),
				),
				Story.then(
					route,
					new TrafficIncumbentRegistered({
						incumbent: INCUMBENT_TARGET,
						ttlSeconds: TTL_300,
						policy,
					}),
				),
				Story.when(
					new ProposeBudgetMigration({
						aggregateId: route.id,
						to: CHALLENGER_TARGET,
						reason: shiftReason,
						nowMs: decodeEpochMs(1_000),
						preconditionsMet: true,
					}),
				),
				Story.then(
					route,
					new BudgetMigrationProposed({
						from: INCUMBENT_TARGET,
						to: CHALLENGER_TARGET,
						reason: shiftReason,
						proposedAtMs: decodeEpochMs(1_000),
						swapsInWindow: decodeNonNegativeCount(0),
						previousTtlSeconds: TTL_300,
					}),
				),
				Story.call(TrafficRoutingBackend.lowerTtl, {
					routeId,
					ttlSeconds: TTL_30,
					previousTtlSeconds: TTL_300,
				}),
				Story.succeed(TrafficRoutingBackend.lowerTtl, {
					appliedTtlSeconds: TTL_30,
					waitedSeconds: 300,
				}),
				Story.then(route, new CutoverTtlLowered({ ttlSeconds: TTL_30 })),
				Story.call(TrafficRoutingBackend.applyWeight, {
					routeId,
					to: CHALLENGER_TARGET,
					weightPercent: WEIGHT_10,
				}),
				Story.succeed(TrafficRoutingBackend.applyWeight, {
					appliedWeightPercent: WEIGHT_10,
				}),
				Story.then(
					route,
					new CutoverRampAdvanced({
						targetWeightPercent: WEIGHT_10,
						to: CHALLENGER_TARGET,
					}),
				),
				Story.call(TrafficRoutingBackend.observeHealth, {
					routeId,
					to: CHALLENGER_TARGET,
					weightPercent: WEIGHT_10,
				}),
				Story.succeed(TrafficRoutingBackend.observeHealth, {
					healthy: true,
					observedAtMs: decodeEpochMs(305_000),
					summary: NonEmptyReason.make("ok"),
				}),
				Story.call(TrafficRoutingBackend.applyWeight, {
					routeId,
					to: CHALLENGER_TARGET,
					weightPercent: WEIGHT_50,
				}),
				Story.succeed(TrafficRoutingBackend.applyWeight, {
					appliedWeightPercent: WEIGHT_50,
				}),
				Story.then(
					route,
					new CutoverRampAdvanced({
						targetWeightPercent: WEIGHT_50,
						to: CHALLENGER_TARGET,
					}),
				),
				Story.call(TrafficRoutingBackend.observeHealth, {
					routeId,
					to: CHALLENGER_TARGET,
					weightPercent: WEIGHT_50,
				}),
				Story.succeed(TrafficRoutingBackend.observeHealth, {
					healthy: true,
					observedAtMs: decodeEpochMs(305_000),
					summary: NonEmptyReason.make("ok"),
				}),
				Story.call(TrafficRoutingBackend.applyWeight, {
					routeId,
					to: CHALLENGER_TARGET,
					weightPercent: WEIGHT_100,
				}),
				Story.succeed(TrafficRoutingBackend.applyWeight, {
					appliedWeightPercent: WEIGHT_100,
				}),
				Story.then(
					route,
					new CutoverRampAdvanced({
						targetWeightPercent: WEIGHT_100,
						to: CHALLENGER_TARGET,
					}),
				),
				Story.call(TrafficRoutingBackend.observeHealth, {
					routeId,
					to: CHALLENGER_TARGET,
					weightPercent: WEIGHT_100,
				}),
				Story.succeed(TrafficRoutingBackend.observeHealth, {
					healthy: true,
					observedAtMs: decodeEpochMs(305_000),
					summary: NonEmptyReason.make("ok"),
				}),
				Story.then(
					route,
					new CutoverCompleted({
						incumbent: CHALLENGER_TARGET,
						completedAtMs: decodeEpochMs(305_000),
						swapsInWindow: decodeNonNegativeCount(1),
					}),
				),
				Story.when(
					new ProposeBudgetMigration({
						aggregateId: route.id,
						to: INCUMBENT_TARGET,
						reason: NonEmptyReason.make("inside-flip-window"),
						nowMs: decodeEpochMs(305_500),
						preconditionsMet: true,
					}),
				),
				Story.rejected(
					new CutoverFlipLimitExceeded({
						swapsInWindow: decodeNonNegativeCount(1),
						maxSwapsPerWindow: decodePositiveSwapLimit(1),
					}),
				),
				Story.when(
					new ProposeBudgetMigration({
						aggregateId: route.id,
						to: INCUMBENT_TARGET,
						reason: NonEmptyReason.make("after-flip-window-decay"),
						nowMs: decodeEpochMs(306_500),
						preconditionsMet: true,
					}),
				),
				Story.then(
					route,
					new BudgetMigrationProposed({
						from: CHALLENGER_TARGET,
						to: INCUMBENT_TARGET,
						reason: NonEmptyReason.make("after-flip-window-decay"),
						proposedAtMs: decodeEpochMs(306_500),
						swapsInWindow: decodeNonNegativeCount(0),
						previousTtlSeconds: TTL_30,
					}),
				),
				Story.view(TrafficRoutingView, route, {
					_tag: "TtlLowering",
					incumbent: CHALLENGER_TARGET,
					challenger: INCUMBENT_TARGET,
					ttlSeconds: TTL_30,
					swapsCompleted: decodeNonNegativeCount(0),
				}),
				Story.call(TrafficRoutingBackend.lowerTtl, {
					routeId,
					ttlSeconds: decodeTtlSeconds(29),
					previousTtlSeconds: TTL_30,
				}),
				Story.fail(
					TrafficRoutingBackend.lowerTtl,
					new RoutingMutationAmbiguous({
						reason: NonEmptyReason.make("second-proposal-ambiguous"),
					}),
				),
				Story.then(
					route,
					new CutoverReconciliationRequired({
						reason: NonEmptyReason.make("second-proposal-ambiguous"),
					}),
				),
			),
		);
	});

	it("enforces rollback cooldown before proposing after RolledBack", async () => {
		const routeId = TrafficRouteId.make("route-rollback-cooldown");
		const route = TrafficRoute.ref(routeId);
		const policy = {
			cooldownMs: decodeNonNegativeMs(0),
			rollbackCooldownMs: decodeNonNegativeMs(30_000),
			flipWindowMs: decodeNonNegativeMs(86_400_000),
			maxSwapsPerWindow: decodePositiveSwapLimit(4),
		};

		await Effect.runPromise(
			story(
				Story.when(
					new RegisterTrafficIncumbent({
						aggregateId: route.id,
						incumbent: INCUMBENT_TARGET,
						ttlSeconds: TTL_300,
						policy,
					}),
				),
				Story.then(
					route,
					new TrafficIncumbentRegistered({
						incumbent: INCUMBENT_TARGET,
						ttlSeconds: TTL_300,
						policy,
					}),
				),
				Story.when(
					new ProposeBudgetMigration({
						aggregateId: route.id,
						to: CHALLENGER_TARGET,
						reason: NonEmptyReason.make("shift"),
						nowMs: decodeEpochMs(1_000),
						preconditionsMet: true,
					}),
				),
				Story.then(
					route,
					new BudgetMigrationProposed({
						from: INCUMBENT_TARGET,
						to: CHALLENGER_TARGET,
						reason: NonEmptyReason.make("shift"),
						proposedAtMs: decodeEpochMs(1_000),
						swapsInWindow: decodeNonNegativeCount(0),
						previousTtlSeconds: TTL_300,
					}),
				),
				Story.when(
					new RollbackTrafficCutover({
						aggregateId: route.id,
						expectedVersion: 1,
						reason: NonEmptyReason.make("older-cutover"),
						rolledBackAtMs: decodeEpochMs(5000),
					}),
				),
				Story.rejected(
					new CutoverPreconditionRefused({ reason: "preconditions-failed" }),
				),
				Story.when(
					new RollbackTrafficCutover({
						expectedVersion: 2,
						aggregateId: route.id,
						reason: NonEmptyReason.make("early"),
						rolledBackAtMs: decodeEpochMs(999),
					}),
				),
				Story.rejected(
					new CutoverPreconditionRefused({ reason: "preconditions-failed" }),
				),
				Story.when(
					new RollbackTrafficCutover({
						expectedVersion: 2,
						aggregateId: route.id,
						reason: NonEmptyReason.make("canary-failed"),
						rolledBackAtMs: decodeEpochMs(5_000),
					}),
				),
				Story.then(
					route,
					new CutoverRolledBack({
						restored: INCUMBENT_TARGET,
						reason: NonEmptyReason.make("canary-failed"),
						rolledBackAtMs: decodeEpochMs(5_000),
						restoredTtlSeconds: TTL_300,
					}),
				),
				Story.when(
					new ProposeBudgetMigration({
						aggregateId: route.id,
						to: CHALLENGER_TARGET,
						reason: NonEmptyReason.make("too-soon-after-rollback"),
						nowMs: decodeEpochMs(10_000),
						preconditionsMet: true,
					}),
				),
				Story.rejected(
					new CutoverCooldownActive({
						nextAllowedAtMs: decodeEpochMs(35_000),
						nowMs: decodeEpochMs(10_000),
					}),
				),
				Story.when(
					new FlagCutoverReconciliation({
						aggregateId: route.id,
						reason: NonEmptyReason.make("verify-restoration"),
					}),
				),
				Story.then(
					route,
					new CutoverReconciliationRequired({
						reason: NonEmptyReason.make("verify-restoration"),
					}),
				),
				Story.when(
					new FlagCutoverReconciliation({
						aggregateId: route.id,
						reason: NonEmptyReason.make("repeat-verification"),
					}),
				),
				Story.then(
					route,
					new CutoverReconciliationRequired({
						reason: NonEmptyReason.make("repeat-verification"),
					}),
				),
				Story.when(
					new ResolveTrafficCutoverReconciliation({
						expectedVersion: 4,
						aggregateId: route.id,
						resolvedAtMs: decodeEpochMs(5000),
					}),
				),
				Story.rejected(
					new CutoverPreconditionRefused({ reason: "preconditions-failed" }),
				),
				Story.when(
					new ResolveTrafficCutoverReconciliation({
						expectedVersion: 5,
						aggregateId: route.id,
						resolvedAtMs: decodeEpochMs(4999),
					}),
				),
				Story.rejected(
					new CutoverPreconditionRefused({ reason: "preconditions-failed" }),
				),
				Story.when(
					new ResolveTrafficCutoverReconciliation({
						expectedVersion: 5,
						aggregateId: route.id,
						resolvedAtMs: decodeEpochMs(5000),
					}),
				),
				Story.then(
					route,
					new CutoverReconciliationResolved({
						incumbent: INCUMBENT_TARGET,
						ttlSeconds: TTL_300,
						policy,
						resolvedAtMs: decodeEpochMs(5000),
					}),
				),
				Story.view(TrafficRoutingView, route, {
					_tag: "Steady",
					lastRollbackAtMs: decodeEpochMs(5000),
					lastCompletedAtMs: decodeEpochMs(5000),
				}),
				Story.when(
					new ProposeBudgetMigration({
						aggregateId: route.id,
						to: CHALLENGER_TARGET,
						reason: NonEmptyReason.make("too-soon-after-reconciliation"),
						nowMs: decodeEpochMs(34999),
						preconditionsMet: true,
					}),
				),
				Story.rejected(
					new CutoverCooldownActive({
						nextAllowedAtMs: decodeEpochMs(35000),
						nowMs: decodeEpochMs(34999),
					}),
				),
				Story.call(TrafficRoutingBackend.lowerTtl, {
					routeId,
					ttlSeconds: TTL_30,
					previousTtlSeconds: TTL_300,
				}),
				Story.succeed(TrafficRoutingBackend.lowerTtl, {
					appliedTtlSeconds: TTL_30,
					waitedSeconds: 300,
				}),
				Story.then(
					route,
					new CutoverReconciliationRequired({
						reason: NonEmptyReason.make("cutover-aborted"),
					}),
				),
				Story.view(TrafficRoutingView, route, {
					_tag: "ReconciliationRequired",
					lastRollbackAtMs: decodeEpochMs(5000),
				}),
			),
		);
	});

	it("rejects FlagCutoverReconciliation before incumbent registration", async () => {
		const routeId = TrafficRouteId.make("route-flag-unregistered");
		const route = TrafficRoute.ref(routeId);

		await Effect.runPromise(
			story(
				Story.when(
					new FlagCutoverReconciliation({
						aggregateId: route.id,
						reason: NonEmptyReason.make("orphan-reconcile"),
					}),
				),
				Story.rejected(
					new CutoverPreconditionRefused({
						reason: "incumbent-not-registered",
					}),
				),
			),
		);
	});

	it("preserves flip-window swap accounting when reconciliation resolves", async () => {
		const routeId = TrafficRouteId.make("route-flip-through-reconcile");
		const route = TrafficRoute.ref(routeId);
		const policy = {
			cooldownMs: decodeNonNegativeMs(0),
			rollbackCooldownMs: decodeNonNegativeMs(0),
			flipWindowMs: decodeNonNegativeMs(10_000),
			maxSwapsPerWindow: decodePositiveSwapLimit(1),
		};
		const reconcileReason = NonEmptyReason.make("weight-apply-ambiguous");

		await Effect.runPromise(
			story(
				Story.when(
					new RegisterTrafficIncumbent({
						aggregateId: route.id,
						incumbent: INCUMBENT_TARGET,
						ttlSeconds: TTL_300,
						policy,
					}),
				),
				Story.then(
					route,
					new TrafficIncumbentRegistered({
						incumbent: INCUMBENT_TARGET,
						ttlSeconds: TTL_300,
						policy,
					}),
				),
				Story.when(
					new ProposeBudgetMigration({
						aggregateId: route.id,
						to: CHALLENGER_TARGET,
						reason: NonEmptyReason.make("budget-shift"),
						nowMs: decodeEpochMs(1_000),
						preconditionsMet: true,
					}),
				),
				Story.then(
					route,
					new BudgetMigrationProposed({
						from: INCUMBENT_TARGET,
						to: CHALLENGER_TARGET,
						reason: NonEmptyReason.make("budget-shift"),
						proposedAtMs: decodeEpochMs(1_000),
						swapsInWindow: decodeNonNegativeCount(0),
						previousTtlSeconds: TTL_300,
					}),
				),
				Story.call(TrafficRoutingBackend.lowerTtl, {
					routeId,
					ttlSeconds: TTL_30,
					previousTtlSeconds: TTL_300,
				}),
				Story.succeed(TrafficRoutingBackend.lowerTtl, {
					appliedTtlSeconds: TTL_30,
					waitedSeconds: 300,
				}),
				Story.then(route, new CutoverTtlLowered({ ttlSeconds: TTL_30 })),
				Story.call(TrafficRoutingBackend.applyWeight, {
					routeId,
					to: CHALLENGER_TARGET,
					weightPercent: WEIGHT_10,
				}),
				Story.succeed(TrafficRoutingBackend.applyWeight, {
					appliedWeightPercent: WEIGHT_10,
				}),
				Story.then(
					route,
					new CutoverRampAdvanced({
						targetWeightPercent: WEIGHT_10,
						to: CHALLENGER_TARGET,
					}),
				),
				Story.call(TrafficRoutingBackend.observeHealth, {
					routeId,
					to: CHALLENGER_TARGET,
					weightPercent: WEIGHT_10,
				}),
				Story.succeed(TrafficRoutingBackend.observeHealth, {
					healthy: true,
					observedAtMs: decodeEpochMs(305_000),
					summary: NonEmptyReason.make("ok"),
				}),
				Story.call(TrafficRoutingBackend.applyWeight, {
					routeId,
					to: CHALLENGER_TARGET,
					weightPercent: WEIGHT_50,
				}),
				Story.succeed(TrafficRoutingBackend.applyWeight, {
					appliedWeightPercent: WEIGHT_50,
				}),
				Story.then(
					route,
					new CutoverRampAdvanced({
						targetWeightPercent: WEIGHT_50,
						to: CHALLENGER_TARGET,
					}),
				),
				Story.call(TrafficRoutingBackend.observeHealth, {
					routeId,
					to: CHALLENGER_TARGET,
					weightPercent: WEIGHT_50,
				}),
				Story.succeed(TrafficRoutingBackend.observeHealth, {
					healthy: true,
					observedAtMs: decodeEpochMs(305_000),
					summary: NonEmptyReason.make("ok"),
				}),
				Story.call(TrafficRoutingBackend.applyWeight, {
					routeId,
					to: CHALLENGER_TARGET,
					weightPercent: WEIGHT_100,
				}),
				Story.succeed(TrafficRoutingBackend.applyWeight, {
					appliedWeightPercent: WEIGHT_100,
				}),
				Story.then(
					route,
					new CutoverRampAdvanced({
						targetWeightPercent: WEIGHT_100,
						to: CHALLENGER_TARGET,
					}),
				),
				Story.call(TrafficRoutingBackend.observeHealth, {
					routeId,
					to: CHALLENGER_TARGET,
					weightPercent: WEIGHT_100,
				}),
				Story.succeed(TrafficRoutingBackend.observeHealth, {
					healthy: true,
					observedAtMs: decodeEpochMs(305_000),
					summary: NonEmptyReason.make("ok"),
				}),
				Story.then(
					route,
					new CutoverCompleted({
						incumbent: CHALLENGER_TARGET,
						completedAtMs: decodeEpochMs(305_000),
						swapsInWindow: decodeNonNegativeCount(1),
					}),
				),
				Story.when(
					new FlagCutoverReconciliation({
						aggregateId: route.id,
						reason: reconcileReason,
					}),
				),
				Story.then(
					route,
					new CutoverReconciliationRequired({ reason: reconcileReason }),
				),
				Story.when(
					new ResolveTrafficCutoverReconciliation({
						expectedVersion: 8,
						aggregateId: route.id,
						resolvedAtMs: decodeEpochMs(308_000),
					}),
				),
				Story.then(
					route,
					new CutoverReconciliationResolved({
						incumbent: CHALLENGER_TARGET,
						ttlSeconds: TTL_30,
						policy,
						resolvedAtMs: decodeEpochMs(308_000),
					}),
				),
				Story.when(
					new ProposeBudgetMigration({
						aggregateId: route.id,
						to: INCUMBENT_TARGET,
						reason: NonEmptyReason.make("inside-flip-window-after-reconcile"),
						nowMs: decodeEpochMs(309_000),
						preconditionsMet: true,
					}),
				),
				Story.rejected(
					new CutoverFlipLimitExceeded({
						swapsInWindow: decodeNonNegativeCount(1),
						maxSwapsPerWindow: decodePositiveSwapLimit(1),
					}),
				),
			),
		);
	});

	it.each(["before", "after", "intervening"])(
		"reconciles aborts with %s timing and restores only the current recorded change",
		async (phase) => {
			const defect = `cutover-abort-${phase}`;
			const routeId = TrafficRouteId.make("route-ttl-compensate");
			const route = TrafficRoute.ref(routeId);
			const policy = {
				cooldownMs: decodeNonNegativeMs(0),
				rollbackCooldownMs: decodeNonNegativeMs(0),
				flipWindowMs: decodeNonNegativeMs(86_400_000),
				maxSwapsPerWindow: decodePositiveSwapLimit(4),
			};

			await Effect.runPromise(
				story(
					Story.when(
						new RegisterTrafficIncumbent({
							aggregateId: route.id,
							incumbent: INCUMBENT_TARGET,
							ttlSeconds: TTL_300,
							policy,
						}),
					),
					Story.then(
						route,
						new TrafficIncumbentRegistered({
							incumbent: INCUMBENT_TARGET,
							ttlSeconds: TTL_300,
							policy,
						}),
					),
					Story.when(
						new ProposeBudgetMigration({
							aggregateId: route.id,
							to: CHALLENGER_TARGET,
							reason: NonEmptyReason.make("budget-shift"),
							nowMs: decodeEpochMs(1_000),
							preconditionsMet: true,
						}),
					),
					Story.then(
						route,
						new BudgetMigrationProposed({
							from: INCUMBENT_TARGET,
							to: CHALLENGER_TARGET,
							reason: NonEmptyReason.make("budget-shift"),
							proposedAtMs: decodeEpochMs(1_000),
							swapsInWindow: decodeNonNegativeCount(0),
							previousTtlSeconds: TTL_300,
						}),
					),
					Story.call(TrafficRoutingBackend.lowerTtl, {
						routeId,
						ttlSeconds: TTL_30,
						previousTtlSeconds: TTL_300,
					}),
					...(phase === "before"
						? [Story.die(TrafficRoutingBackend.lowerTtl, defect)]
						: [
								Story.succeed(TrafficRoutingBackend.lowerTtl, {
									appliedTtlSeconds: TTL_30,
									waitedSeconds: 300,
								}),
								Story.then(
									route,
									new CutoverTtlLowered({ ttlSeconds: TTL_30 }),
								),
								Story.call(TrafficRoutingBackend.applyWeight, {
									routeId,
									to: CHALLENGER_TARGET,
									weightPercent: WEIGHT_10,
								}),
								...(phase === "intervening"
									? [
											Story.when(
												new FlagCutoverReconciliation({
													aggregateId: route.id,
													reason: NonEmptyReason.make("manual-change"),
												}),
											),
											Story.then(
												route,
												new CutoverReconciliationRequired({
													reason: NonEmptyReason.make("manual-change"),
												}),
											),
										]
									: []),
								Story.die(TrafficRoutingBackend.applyWeight, defect),
							]),
					Story.then(
						route,
						new CutoverReconciliationRequired({
							reason: NonEmptyReason.make("cutover-aborted"),
						}),
					),
					...(phase !== "after"
						? []
						: [
								Story.call(TrafficRoutingBackend.restoreTtl, {
									routeId,
									ttlSeconds: TTL_300,
								}),
								Story.succeed(TrafficRoutingBackend.restoreTtl, {
									restoredAtMs: decodeEpochMs(305_000),
									appliedTtlSeconds: TTL_300,
								}),
							]),
					Story.saga(ExecuteProgressiveCutover, `0000000000000002/${routeId}`, {
						_tag: "Died",
						defect,
					}),
				),
			);
		},
	);

	it("clears ReconciliationRequired via ResolveTrafficCutoverReconciliation", async () => {
		const routeId = TrafficRouteId.make("route-resolve");
		const route = TrafficRoute.ref(routeId);
		const policy = {
			cooldownMs: decodeNonNegativeMs(0),
			rollbackCooldownMs: decodeNonNegativeMs(0),
			flipWindowMs: decodeNonNegativeMs(86_400_000),
			maxSwapsPerWindow: decodePositiveSwapLimit(4),
		};

		await Effect.runPromise(
			story(
				Story.when(
					new RegisterTrafficIncumbent({
						aggregateId: route.id,
						incumbent: INCUMBENT_TARGET,
						ttlSeconds: TTL_300,
						policy,
					}),
				),
				Story.then(
					route,
					new TrafficIncumbentRegistered({
						incumbent: INCUMBENT_TARGET,
						ttlSeconds: TTL_300,
						policy,
					}),
				),
				Story.when(
					new FlagCutoverReconciliation({
						aggregateId: route.id,
						reason: NonEmptyReason.make("ambiguous-dns"),
					}),
				),
				Story.then(
					route,
					new CutoverReconciliationRequired({
						reason: NonEmptyReason.make("ambiguous-dns"),
					}),
				),
				Story.when(
					new ResolveTrafficCutoverReconciliation({
						expectedVersion: 2,
						aggregateId: route.id,
						resolvedAtMs: decodeEpochMs(8_000),
					}),
				),
				Story.then(
					route,
					new CutoverReconciliationResolved({
						incumbent: INCUMBENT_TARGET,
						ttlSeconds: TTL_300,
						policy,
						resolvedAtMs: decodeEpochMs(8_000),
					}),
				),
				Story.view(TrafficRoutingView, route, {
					_tag: "Steady",
					incumbent: INCUMBENT_TARGET,
					ttlSeconds: TTL_300,
					swapsCompleted: decodeNonNegativeCount(0),
				}),
			),
		);
	});
});
