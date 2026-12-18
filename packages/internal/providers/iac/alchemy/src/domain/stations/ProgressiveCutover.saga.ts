import * as Domain from "@alchemy.run/domain";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Activity } from "effect/workflow";
import {
	CloudBackendTarget,
	decodeLoweredTtlEvidence,
	decodeNonNegativeSeconds,
	EpochMs,
	NonEmptyReason,
	ProgressiveRampPlan,
	RampWeightPercent,
	TrafficRouteId,
	TtlSeconds,
} from "./ids.js";
import {
	CompleteTrafficCutover,
	CutoverNotInProgress,
	CutoverPreconditionRefused,
	FlagCutoverReconciliation,
	RecordRampStep,
	RecordTtlLowered,
	RollbackTrafficCutover,
	TrafficRoute,
} from "./TrafficRoute.aggregate.js";

export class RoutingMutationAmbiguous extends Domain.Rejection(
	"RoutingMutationAmbiguous",
	{
		reason: NonEmptyReason,
	},
) {}

export class TrafficRoutingBackend extends Domain.ExternalSystem(
	"TrafficRoutingBackend",
	{
		lowerTtl: {
			args: {
				routeId: TrafficRouteId,
				ttlSeconds: TtlSeconds,
				previousTtlSeconds: TtlSeconds,
			},
			success: {
				appliedTtlSeconds: TtlSeconds,
				waitedSeconds: Schema.Int,
			},
			error: [RoutingMutationAmbiguous],
		},
		applyWeight: {
			args: {
				routeId: TrafficRouteId,
				to: CloudBackendTarget,
				weightPercent: RampWeightPercent,
			},
			success: {
				appliedWeightPercent: RampWeightPercent,
			},
			error: [RoutingMutationAmbiguous],
		},
		observeHealth: {
			args: {
				routeId: TrafficRouteId,
				to: CloudBackendTarget,
				weightPercent: RampWeightPercent,
			},
			success: {
				healthy: Schema.Boolean,
				observedAtMs: EpochMs,
				summary: NonEmptyReason,
			},
			error: [RoutingMutationAmbiguous],
		},
		restoreIncumbent: {
			args: {
				routeId: TrafficRouteId,
				reason: NonEmptyReason,
			},
			success: {
				restored: Schema.Boolean,
			},
			error: [RoutingMutationAmbiguous],
		},
		restoreTtl: {
			args: {
				routeId: TrafficRouteId,
				ttlSeconds: TtlSeconds,
			},
			success: {
				restoredAtMs: EpochMs,
				appliedTtlSeconds: TtlSeconds,
			},
			error: [RoutingMutationAmbiguous],
		},
	},
) {}

export class ExecuteProgressiveCutover extends Domain.Saga(
	"ExecuteProgressiveCutover",
	{
		key: Schema.NonEmptyString,
		input: {
			proposalVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
			routeId: TrafficRouteId,
			to: CloudBackendTarget,
			rampPlan: ProgressiveRampPlan,
			lowTtlSeconds: TtlSeconds,
			previousTtlSeconds: TtlSeconds,
			proposedAtMs: EpochMs,
		},
		rejects: [CutoverNotInProgress, CutoverPreconditionRefused],
	},
	{
		description:
			"Lower DNS TTL, ramp traffic progressively across cloud targets with health probes, roll back on unhealthy probes, and fail closed to reconciliation on ambiguous noRollback errors.",
	},
) {}

export const ExecuteProgressiveCutoverLive = ExecuteProgressiveCutover.toLayer(
	Effect.gen(function* () {
		const routes = yield* TrafficRoute;
		const backend = yield* TrafficRoutingBackend;

		return Effect.fn(function* ({
			routeId: key,
			proposalVersion,
			to,
			rampPlan,
			lowTtlSeconds,
			previousTtlSeconds,
			proposedAtMs,
		}) {
			const flagReconciliation = (reason: NonEmptyReason) =>
				routes
					.send(new FlagCutoverReconciliation({ aggregateId: key, reason }))
					.pipe(
						Effect.catchTag("CutoverPreconditionRefused", () => Effect.void),
						Effect.asVoid,
					);
			let recorded = false;
			yield* Effect.void.pipe(
				ExecuteProgressiveCutover.withCompensation(() =>
					Effect.gen(function* () {
						const flaggedAt = yield* Activity.make({
							name: "flag-aborted-cutover",
							success: Schema.Int,
							execute: routes
								.send(
									new FlagCutoverReconciliation({
										aggregateId: key,
										reason: NonEmptyReason.make("cutover-aborted"),
									}),
								)
								.pipe(
									Effect.map((receipt) => receipt.version),
									Effect.catchTag("CutoverPreconditionRefused", () =>
										Effect.succeed(0),
									),
								),
						});
						if (!recorded || flaggedAt - 1 !== expectedVersion) {
							return;
						}
						yield* Activity.make({
							name: "compensate-restore-ttl-after-record",
							execute: backend
								.restoreTtl({
									routeId: key,
									ttlSeconds: previousTtlSeconds,
								})
								.pipe(
									Effect.catchTag(
										"RoutingMutationAmbiguous",
										() => Effect.void,
									),
									Effect.asVoid,
								),
						});
					}),
				),
			);
			const lowered = yield* Activity.make({
				name: "lower-dns-ttl",
				success: Schema.Struct({
					appliedTtlSeconds: TtlSeconds,
					waitedSeconds: Schema.Int,
				}),
				error: RoutingMutationAmbiguous,
				execute: backend.lowerTtl({
					routeId: key,
					ttlSeconds: lowTtlSeconds,
					previousTtlSeconds,
				}),
			}).pipe(Effect.result);

			if (lowered._tag === "Failure") {
				yield* Activity.make({
					name: "flag-ttl-reconciliation",
					execute: flagReconciliation(lowered.failure.reason),
				});
				return;
			}

			if (lowered.success.waitedSeconds < previousTtlSeconds) {
				yield* Activity.make({
					name: "flag-ttl-wait-reconciliation",
					execute: flagReconciliation(
						NonEmptyReason.make("ttl-wait-insufficient"),
					),
				});
				return;
			}

			if (lowered.success.appliedTtlSeconds >= previousTtlSeconds) {
				yield* Activity.make({
					name: "flag-ttl-level-reconciliation",
					execute: flagReconciliation(NonEmptyReason.make("ttl-not-lowered")),
				});
				return;
			}

			if (lowered.success.appliedTtlSeconds !== lowTtlSeconds) {
				yield* Activity.make({
					name: "flag-ttl-mismatch-before-ramp",
					execute: flagReconciliation(
						NonEmptyReason.make("lowered-ttl-mismatch"),
					),
				});
				return;
			}
			yield* Activity.make({
				name: "record-ttl-lowered",
				error: Schema.Union([CutoverNotInProgress, CutoverPreconditionRefused]),
				execute: routes
					.send(
						new RecordTtlLowered({
							aggregateId: key,
							expectedVersion: proposalVersion,
							evidence: decodeLoweredTtlEvidence({
								previousTtlSeconds,
								loweredTtlSeconds: lowered.success.appliedTtlSeconds,
								waitedSeconds: decodeNonNegativeSeconds(
									lowered.success.waitedSeconds,
								),
							}),
						}),
					)
					.pipe(Effect.asVoid),
			});
			recorded = true;
			let expectedVersion = proposalVersion + 1;
			let lastObserved = proposedAtMs;
			for (const weightPercent of rampPlan) {
				const applied = yield* Activity.make({
					name: `apply-weight-${weightPercent}`,
					success: Schema.Struct({ appliedWeightPercent: RampWeightPercent }),
					error: RoutingMutationAmbiguous,
					execute: backend.applyWeight({
						routeId: key,
						to,
						weightPercent,
					}),
				}).pipe(Effect.result);

				if (applied._tag === "Failure") {
					yield* Activity.make({
						name: `flag-weight-reconciliation-${weightPercent}`,
						execute: flagReconciliation(applied.failure.reason),
					});
					return;
				}

				if (applied.success.appliedWeightPercent !== weightPercent) {
					yield* Activity.make({
						name: `flag-weight-mismatch-${weightPercent}`,
						execute: flagReconciliation(NonEmptyReason.make("weight-mismatch")),
					});
					return;
				}

				yield* Activity.make({
					name: `record-ramp-${weightPercent}`,
					error: Schema.Union([
						CutoverNotInProgress,
						CutoverPreconditionRefused,
					]),
					execute: routes
						.send(
							new RecordRampStep({
								aggregateId: key,
								expectedVersion,
								targetWeightPercent: applied.success.appliedWeightPercent,
							}),
						)
						.pipe(Effect.asVoid),
				});

				expectedVersion = expectedVersion + 1;
				const health = yield* Activity.make({
					name: `observe-health-${weightPercent}`,
					success: Schema.Struct({
						healthy: Schema.Boolean,
						observedAtMs: EpochMs,
						summary: NonEmptyReason,
					}),
					error: RoutingMutationAmbiguous,
					execute: backend.observeHealth({
						routeId: key,
						to,
						weightPercent,
					}),
				}).pipe(Effect.result);

				if (health._tag === "Failure") {
					yield* Activity.make({
						name: `flag-health-reconciliation-${weightPercent}`,
						execute: flagReconciliation(health.failure.reason),
					});
					return;
				}

				if (
					health.success.observedAtMs < lastObserved ||
					BigInt(health.success.observedAtMs) - BigInt(proposedAtMs) <
						BigInt(lowered.success.waitedSeconds) * 1000n
				) {
					yield* Activity.make({
						name: `flag-health-time-${weightPercent}`,
						execute: flagReconciliation(
							NonEmptyReason.make("invalid-health-time"),
						),
					});
					return;
				}
				lastObserved = health.success.observedAtMs;
				if (!health.success.healthy) {
					const restored = yield* Activity.make({
						name: `restore-incumbent-${weightPercent}`,
						success: Schema.Struct({ restored: Schema.Boolean }),
						error: RoutingMutationAmbiguous,
						execute: backend.restoreIncumbent({
							routeId: key,
							reason: health.success.summary,
						}),
					}).pipe(Effect.result);

					if (restored._tag === "Failure" || !restored.success.restored) {
						const reason =
							restored._tag === "Failure"
								? restored.failure.reason
								: NonEmptyReason.make(
										`incumbent-restoration-unconfirmed:${health.success.summary}`,
									);
						yield* Activity.make({
							name: `flag-restore-reconciliation-${weightPercent}`,
							execute: flagReconciliation(reason),
						});
						return;
					}

					const ttlRestored = yield* Activity.make({
						name: `restore-ttl-${weightPercent}`,
						success: Schema.Struct({
							appliedTtlSeconds: TtlSeconds,
							restoredAtMs: EpochMs,
						}),
						error: RoutingMutationAmbiguous,
						execute: backend.restoreTtl({
							routeId: key,
							ttlSeconds: previousTtlSeconds,
						}),
					}).pipe(Effect.result);

					if (ttlRestored._tag === "Failure") {
						yield* Activity.make({
							name: `flag-ttl-restore-reconciliation-${weightPercent}`,
							execute: flagReconciliation(ttlRestored.failure.reason),
						});
						return;
					}

					if (ttlRestored.success.appliedTtlSeconds !== previousTtlSeconds) {
						yield* Activity.make({
							name: `flag-ttl-mismatch-${weightPercent}`,
							execute: flagReconciliation(
								NonEmptyReason.make("restored-ttl-mismatch"),
							),
						});
						return;
					}

					if (ttlRestored.success.restoredAtMs < health.success.observedAtMs) {
						yield* Activity.make({
							name: `flag-restore-time-${weightPercent}`,
							execute: flagReconciliation(
								NonEmptyReason.make("invalid-restore-time"),
							),
						});
						return;
					}
					yield* Activity.make({
						name: `record-rollback-${weightPercent}`,
						error: Schema.Union([
							CutoverNotInProgress,
							CutoverPreconditionRefused,
						]),
						execute: routes
							.send(
								new RollbackTrafficCutover({
									aggregateId: key,
									expectedVersion,
									reason: health.success.summary,
									rolledBackAtMs: ttlRestored.success.restoredAtMs,
								}),
							)
							.pipe(Effect.asVoid),
					});
					return;
				}
				if (weightPercent === 100) {
					yield* Activity.make({
						name: "complete-cutover",
						error: Schema.Union([
							CutoverNotInProgress,
							CutoverPreconditionRefused,
						]),
						execute: routes
							.send(
								new CompleteTrafficCutover({
									aggregateId: key,
									expectedVersion,
									completedAtMs: health.success.observedAtMs,
								}),
							)
							.pipe(Effect.asVoid),
					});
					return;
				}
			}
		});
	}),
);
