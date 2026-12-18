import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Domain from "@alchemy.run/domain";
import { NodeHttpServer } from "@effect/platform-node";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HttpServer from "effect/http/HttpServer";
import * as Layer from "effect/Layer";
import { afterEach, describe, expect, it } from "vitest";
import {
	ApproverId,
	CampTargetId,
	CdCampRealizer,
	CdDeliveryFlow,
	CdFanoutId,
	CdPromotionId,
	CdReleaseApi,
	CdVerificationGate,
	DeliveryFlowTarget,
	DeliveryRunId,
	EpochMs,
	FreightAlias,
	FreightDigest,
	NonEmptyReason,
	NonNegativeCount,
	RealizationRef,
	RevisionRef,
	StageId,
	UniqueCampWave,
	UniqueStageList,
	WarehouseId,
} from "../src/domain/cd/index.js";
import {
	createCdDeliveryFlowRouterLayer,
	createCdReleaseInMemoryLayer,
	createCdReleaseSqliteLayer,
} from "../src/host/cd/index.js";
import { readCheckpoint } from "../src/host/checkpoint.js";
import { createNodeSqliteDriver } from "./support/node-sqlite-driver.js";

const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

const RealizerStub = CdCampRealizer.toLayer(
	Effect.succeed({
		realizeCamp: ({ promotionId, campId }) =>
			Effect.succeed({
				realizationRef: RealizationRef.make(`ref:${promotionId}:${campId}`),
			}),
		rollbackCamp: () => Effect.succeed({ rolledBack: true }),
	}),
);

const PassingGateStub = CdVerificationGate.toLayer(
	Effect.succeed({
		evaluate: () =>
			Effect.succeed({
				passed: true,
				summary: NonEmptyReason.make("all slo probes green"),
			}),
	}),
);

describe("@hobo/iac-alchemy/host/cd portable hosting (InMemory, HTTP, SQLite)", () => {
	it("serves CdReleaseApi in-process and over real HTTP transport via NodeHttpServer.layerTest + Domain.protocolHttp", async () => {
		const promoId = CdPromotionId.make("promo-http-1");
		const fanoutId = CdFanoutId.make("fanout-http-1");
		const campId = CampTargetId.make("camp-us-east");
		const digest = FreightDigest.make("sha256:http-v1");

		const InMemoryWorld = createCdReleaseInMemoryLayer(
			RealizerStub,
			PassingGateStub,
		);
		const inProcessView = await Effect.runPromise(
			Effect.gen(function* () {
				const client = yield* CdReleaseApi.clientInProcess;
				const reqReceipt = yield* client.RequestCdPromotion({
					aggregateId: promoId,
					campId,
					freightDigest: digest,
					requiresApproval: true,
				});
				const pending = yield* client.CdPromotionStatusView.get(promoId, {
					atLeast: readCheckpoint(reqReceipt),
				});
				const fanoutReceipt = yield* client.StartCdFanout({
					aggregateId: fanoutId,
					freightDigest: digest,
					campIds: UniqueCampWave.make([campId]),
					maxFailures: NonNegativeCount.make(0),
				});
				const fanout = yield* client.CdFanoutStatusView.get(fanoutId, {
					atLeast: readCheckpoint(fanoutReceipt),
				});
				return { pending, fanout };
			}).pipe(Effect.scoped, Effect.provide(InMemoryWorld)),
		);
		expect(inProcessView.pending?._tag).toBe("PendingApproval");
		expect(inProcessView.fanout?._tag).toBe("Running");

		const ApiServer = Layer.unwrap(
			Effect.gen(function* () {
				const api = yield* CdReleaseApi;
				return HttpServer.serve()(api.fetch);
			}),
		).pipe(
			Layer.provide(
				createCdReleaseInMemoryLayer(RealizerStub, PassingGateStub),
			),
			Layer.provideMerge(NodeHttpServer.layerTest),
		);

		const HttpWorld = Layer.provideMerge(Domain.protocolHttp(""), ApiServer);

		const httpResult = await Effect.runPromise(
			Effect.gen(function* () {
				const client = yield* CdReleaseApi.client;
				const reqReceipt = yield* client.RequestCdPromotion({
					aggregateId: promoId,
					campId,
					freightDigest: digest,
					requiresApproval: true,
				});
				const pending = yield* client.CdPromotionStatusView.get(promoId, {
					atLeast: readCheckpoint(reqReceipt),
				});
				const approvedReceipt = yield* client.ApproveCdPromotion({
					aggregateId: promoId,
					approver: ApproverId.make("operator-http"),
				});
				const afterApproval = yield* client.CdPromotionStatusView.get(promoId, {
					atLeast: readCheckpoint(approvedReceipt),
				});
				return { pending, afterApproval };
			}).pipe(Effect.scoped, Effect.provide(HttpWorld)),
		);

		expect(httpResult.pending?._tag).toBe("PendingApproval");
		expect(httpResult.afterApproval?._tag).not.toBe("PendingApproval");
	});

	it("persists CdRelease state and materialized views across SQLite host restarts", async () => {
		const dir = mkdtempSync(join(tmpdir(), "hobo-cd-host-sqlite-"));
		tempDirs.push(dir);
		const dbPath = join(dir, "cd-release.sqlite");
		const promoId = CdPromotionId.make("promo-sqlite-1");
		const campId = CampTargetId.make("camp-eu-central");
		const digest = FreightDigest.make("sha256:sqlite-v1");

		const first = createNodeSqliteDriver({ path: dbPath });
		try {
			const FirstWorld = createCdReleaseSqliteLayer(
				first,
				RealizerStub,
				PassingGateStub,
			);
			await Effect.runPromise(
				Effect.gen(function* () {
					const client = yield* CdReleaseApi.clientInProcess;
					const receipt = yield* client.RequestCdPromotion({
						aggregateId: promoId,
						campId,
						freightDigest: digest,
						requiresApproval: true,
					});
					yield* client.CdPromotionStatusView.get(promoId, {
						atLeast: readCheckpoint(receipt),
					});
				}).pipe(Effect.scoped, Effect.provide(FirstWorld)),
			);
		} finally {
			first.close();
		}

		const reopened = createNodeSqliteDriver({ path: dbPath });
		try {
			const ReopenedWorld = createCdReleaseSqliteLayer(
				reopened,
				RealizerStub,
				PassingGateStub,
			);
			const persisted = await Effect.runPromise(
				Effect.gen(function* () {
					const client = yield* CdReleaseApi.clientInProcess;
					return yield* client.CdPromotionStatusView.get(promoId);
				}).pipe(Effect.scoped, Effect.provide(ReopenedWorld)),
			);

			expect(persisted).toEqual({
				_tag: "PendingApproval",
				campId,
				freightDigest: digest,
			});
		} finally {
			reopened.close();
		}
	});

	it("routes pluggable CD delivery flows by target and fails closed for unregistered targets", async () => {
		const calls: string[] = [];
		const makeStub = (label: string) => ({
			publishRevision: ({
				deliveryRunId,
			}: {
				readonly deliveryRunId: string;
			}) =>
				Effect.sync(() => {
					calls.push(`${label}:publish:${deliveryRunId}`);
					return {
						outcome: {
							_tag: "Committed" as const,
							revision: RevisionRef.make(`${label}-rev-${deliveryRunId}`),
							targetRef: NonEmptyReason.make(`${label}:target`),
						},
					};
				}),
			observePullRequest: () =>
				Effect.succeed({
					observation: {
						_tag: "Merged" as const,
						mergeRevision: RevisionRef.make(`${label}-merged`),
						summary: NonEmptyReason.make(`${label}-pr-merged`),
					},
				}),
			observeConvergence: ({
				targetRevision,
			}: {
				readonly targetRevision: RevisionRef;
			}) =>
				Effect.succeed({
					observation: {
						_tag: "Converged" as const,
						appliedRevision: targetRevision,
						summary: NonEmptyReason.make(`${label}-converged`),
					},
				}),
			rollbackRevision: ({
				targetRevision,
			}: {
				readonly targetRevision: RevisionRef;
			}) =>
				Effect.succeed({
					rolledBack: true,
					rollbackRevision: RevisionRef.make(
						`${label}-revert-${targetRevision}`,
					),
					summary: NonEmptyReason.make(`${label}-rolled-back`),
				}),
		});

		const RouterLayer = createCdDeliveryFlowRouterLayer({
			"gitops-primary": makeStub("gitops-primary"),
			"release-orchestrator": makeStub("release-orchestrator"),
		});

		const primary = await Effect.runPromise(
			Effect.gen(function* () {
				const flow = yield* CdDeliveryFlow;
				return yield* flow.publishRevision({
					deliveryRunId: DeliveryRunId.make("run-router-1"),
					stageId: StageId.make("dev"),
					campId: CampTargetId.make("camp-dev"),
					freightDigest: FreightDigest.make("sha256:router-v1"),
					flowKind: "gitops-pull",
					flowTarget: DeliveryFlowTarget.make("gitops-primary"),
					previousRevision: null,
				});
			})
				.pipe(Effect.provide(RouterLayer))
				.pipe(Effect.provide(RuntimeContext.phantom)),
		);
		expect(primary.outcome.revision).toBe("gitops-primary-rev-run-router-1");

		const orchestrator = await Effect.runPromise(
			Effect.gen(function* () {
				const flow = yield* CdDeliveryFlow;
				return yield* flow.publishRevision({
					deliveryRunId: DeliveryRunId.make("run-router-2"),
					stageId: StageId.make("prod"),
					campId: CampTargetId.make("camp-prod"),
					freightDigest: FreightDigest.make("sha256:router-v1"),
					flowKind: "release-orchestrator",
					flowTarget: DeliveryFlowTarget.make("release-orchestrator"),
					previousRevision: null,
				});
			})
				.pipe(Effect.provide(RouterLayer))
				.pipe(Effect.provide(RuntimeContext.phantom)),
		);
		expect(orchestrator.outcome.revision).toBe(
			"release-orchestrator-rev-run-router-2",
		);
		expect(calls).toEqual([
			"gitops-primary:publish:run-router-1",
			"release-orchestrator:publish:run-router-2",
		]);

		const missingExit = await Effect.runPromiseExit(
			Effect.gen(function* () {
				const flow = yield* CdDeliveryFlow;
				return yield* flow.publishRevision({
					deliveryRunId: DeliveryRunId.make("run-router-missing"),
					stageId: StageId.make("prod"),
					campId: CampTargetId.make("camp-prod"),
					freightDigest: FreightDigest.make("sha256:router-v1"),
					flowKind: "agent-pull",
					flowTarget: DeliveryFlowTarget.make("unregistered-engine"),
					previousRevision: null,
				});
			})
				.pipe(Effect.provide(RouterLayer))
				.pipe(Effect.provide(RuntimeContext.phantom)),
		);
		expect(Exit.isFailure(missingExit)).toBe(true);
	});

	it("persists Freight, Stage, and Pull DeliveryRun over real HTTP and SQLite restarts", async () => {
		const dir = mkdtempSync(join(tmpdir(), "hobo-cd-kargo-sqlite-"));
		tempDirs.push(dir);
		const dbPath = join(dir, "kargo-pull.sqlite");
		const digest = FreightDigest.make("sha256:kargo-sqlite-v1");
		const stageId = StageId.make("dev");
		const runId = DeliveryRunId.make("run-kargo-sqlite-1");
		const nowMs = EpochMs.make(1_700_000_000_000);
		const flowTarget = DeliveryFlowTarget.make("gitops-primary");

		const FlowLayer = createCdDeliveryFlowRouterLayer({
			"gitops-primary": {
				publishRevision: () =>
					Effect.succeed({
						outcome: {
							_tag: "Committed" as const,
							revision: RevisionRef.make("commit-kargo-1"),
							targetRef: NonEmptyReason.make("gitops:repo@main"),
						},
					}),
				observePullRequest: () =>
					Effect.succeed({
						observation: {
							_tag: "Merged" as const,
							mergeRevision: RevisionRef.make("commit-kargo-1"),
							summary: NonEmptyReason.make("merged"),
						},
					}),
				observeConvergence: ({ targetRevision }) =>
					Effect.succeed({
						observation: {
							_tag: "Converged" as const,
							appliedRevision: targetRevision,
							summary: NonEmptyReason.make("synced-and-healthy"),
						},
					}),
				rollbackRevision: () =>
					Effect.succeed({
						rolledBack: true,
						rollbackRevision: null,
						summary: NonEmptyReason.make("reverted"),
					}),
			},
		});

		const first = createNodeSqliteDriver({ path: dbPath });
		try {
			const ApiServer = Layer.unwrap(
				Effect.gen(function* () {
					const api = yield* CdReleaseApi;
					return HttpServer.serve()(api.fetch);
				}),
			).pipe(
				Layer.provide(
					createCdReleaseSqliteLayer(
						first,
						RealizerStub,
						PassingGateStub,
						undefined,
						FlowLayer,
					),
				),
				Layer.provideMerge(NodeHttpServer.layerTest),
			);
			const HttpWorld = Layer.provideMerge(Domain.protocolHttp(""), ApiServer);

			await Effect.runPromise(
				Effect.gen(function* () {
					const client = yield* CdReleaseApi.client;
					yield* client.RecordFreight({
						aggregateId: digest,
						warehouseId: WarehouseId.make("wh-core"),
						alias: FreightAlias.make("cedar-finch"),
						artifacts: [
							{
								kind: "oci-image",
								repository: "ghcr.io/hobo/service",
								reference: "1.0.0",
								digest,
							},
						],
						recordedAtMs: nowMs,
					});
					yield* client.ConfigureCdStage({
						aggregateId: stageId,
						config: {
							warehouseId: WarehouseId.make("wh-core"),
							upstreamStages: UniqueStageList.make([]),
							availabilityStrategy: "direct",
							quorumCount: null,
							requiredSoakMs: NonNegativeCount.make(0),
							autoPromotion: "newest",
							deliveryFlow: "gitops-pull",
							flowTarget,
							campId: CampTargetId.make("camp-dev"),
							requiresApproval: false,
							implicitHealthVerification: true,
							triggerPullSync: false,
						},
					});
					yield* client.RequestStagePromotion({
						aggregateId: stageId,
						deliveryRunId: runId,
						freightDigest: digest,
						nowMs,
						upstreamQualifications: [],
						manualApprovalExpiresAtMs: null,
					});
					for (let attempt = 0; attempt < 40; attempt += 1) {
						const runView = yield* client.CdDeliveryRunStatusView.get(runId);
						const stageView = yield* client.CdStageStatusView.get(stageId);
						if (
							runView?._tag === "Completed" &&
							stageView?._tag === "Idle" &&
							stageView.currentFreightDigest === digest
						) {
							break;
						}
						yield* Effect.promise(
							() => new Promise((resolve) => setTimeout(resolve, 25)),
						);
					}
				}).pipe(Effect.scoped, Effect.provide(HttpWorld)),
			);
		} finally {
			first.close();
		}

		const reopened = createNodeSqliteDriver({ path: dbPath });
		try {
			const ReopenedWorld = createCdReleaseSqliteLayer(
				reopened,
				RealizerStub,
				PassingGateStub,
				undefined,
				FlowLayer,
			);
			const persisted = await Effect.runPromise(
				Effect.gen(function* () {
					const client = yield* CdReleaseApi.clientInProcess;
					const freightView = yield* client.CdFreightCatalogView.get(digest);
					const stageView = yield* client.CdStageStatusView.get(stageId);
					const runView = yield* client.CdDeliveryRunStatusView.get(runId);
					return { freightView, stageView, runView };
				}).pipe(Effect.scoped, Effect.provide(ReopenedWorld)),
			);

			expect(persisted.runView?._tag).toBe("Completed");
			expect(persisted.stageView?._tag).toBe("Idle");
			if (persisted.stageView?._tag === "Idle") {
				expect(persisted.stageView.currentFreightDigest).toBe(digest);
				expect(persisted.stageView.currentVerified).toBe(true);
			}
			expect(persisted.freightView?._tag).toBe("Active");
			if (persisted.freightView?._tag === "Active") {
				expect(
					persisted.freightView.qualifications.some(
						(entry) => entry.stageId === stageId,
					),
				).toBe(true);
			}
		} finally {
			reopened.close();
		}
	}, 20_000);
});
