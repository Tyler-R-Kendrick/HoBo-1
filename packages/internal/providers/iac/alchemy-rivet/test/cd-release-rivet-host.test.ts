import { rmSync } from "node:fs";
import type { PoolHost } from "@alchemy.run/rivet/Host";
import {
	CampTargetId,
	CdCampRealizer,
	CdPromotionId,
	CdVerificationGate,
	FreightDigest,
	NonEmptyReason,
	RealizationRef,
} from "@hobo/iac-alchemy/domain/cd";
import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import { setupTest } from "rivetkit/test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hostedObjectNames } from "../../../../../../test/rivet-domain-host.js";
import {
	type CdPromotionGateEvent,
	type CdPullWatchEvent,
	createCdPromotionGateRegistry,
	createCdPullWatchRegistry,
	createCdReleaseRivetLayer,
} from "../src/host/cd.js";
import { startLocalRivetTestEngine } from "./support/rivet-test-engine.js";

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

describe("@hobo/iac-alchemy-rivet/host/cd Rivet hosting (InMemory, HTTP, SQLite, Rivet)", () => {
	it("hosts CdRelease on a Rivet node", async () => {
		const buildLayer = (pool: Layer.Layer<PoolHost>) =>
			createCdReleaseRivetLayer({
				name: "CdRelease",
				main: import.meta.url,
				pool,
				realizer: RealizerStub,
				verificationGate: PassingGateStub,
			});
		expect(await hostedObjectNames(buildLayer)).toEqual(["CdRelease"]);
	});

	it("persists CD promotion gates in RivetKit SQLite, broadcasts events, and expires scheduled gates via setupTest", async (testCtx) => {
		const engine = await startLocalRivetTestEngine(
			"hobo-cd-rivet-test-engine-",
		);
		const registry = createCdPromotionGateRegistry({
			endpoint: engine.endpoint,
			token: engine.token,
			httpHost: engine.httpHost,
			httpPort: engine.httpPort,
			startEngine: false,
			noWelcome: true,
			shutdown: { gracePeriodMs: 2_000, disableSignalHandlers: true },
		});

		try {
			const { client } = await setupTest(testCtx, registry);
			const gateActor = client.promotionGate.getOrCreate(["yard-prod-1"]);
			const conn = gateActor.connect();
			const receivedEvents: CdPromotionGateEvent[] = [];
			conn.on("gateUpdated", (payload: CdPromotionGateEvent) => {
				receivedEvents.push(payload);
			});

			try {
				const opened = await conn.openGate({
					promotionId: CdPromotionId.make("promo-rivet-1"),
					campId: CampTargetId.make("camp-us-west"),
					freightDigest: FreightDigest.make("sha256:rivet-v1"),
					deadlineMs: 10_000,
				});
				const deduped = await conn.openGate({
					promotionId: CdPromotionId.make("promo-rivet-1"),
					campId: CampTargetId.make("camp-different"),
					freightDigest: FreightDigest.make("sha256:rivet-v1"),
					deadlineMs: 10_000,
				});
				expect(deduped.campId).toBe(opened.campId);

				const resolved = await conn.resolveGate({
					promotionId: CdPromotionId.make("promo-rivet-1"),
					passed: true,
					summary: NonEmptyReason.make("slo-green"),
				});
				expect(resolved?.status).toBe("passed");
				expect(resolved?.summary).toBe("slo-green");

				await vi.waitFor(() => {
					expect(
						receivedEvents.some(
							(entry) =>
								entry.action === "resolved" &&
								entry.gate.promotionId === "promo-rivet-1",
						),
					).toBe(true);
				});

				await conn.openGate({
					promotionId: CdPromotionId.make("promo-rivet-premature"),
					campId: CampTargetId.make("camp-ap-south"),
					freightDigest: FreightDigest.make("sha256:rivet-premature"),
					deadlineMs: 60_000,
				});
				const premature = await conn.expireGate(
					CdPromotionId.make("promo-rivet-premature"),
				);
				expect(premature.expired).toBe(false);

				await conn.openGate({
					promotionId: CdPromotionId.make("promo-rivet-expiring"),
					campId: CampTargetId.make("camp-eu-west"),
					freightDigest: FreightDigest.make("sha256:rivet-v2"),
					deadlineMs: 60,
				});

				await expect
					.poll(
						async () => {
							const gates = await conn.listGates();
							return gates.find(
								(entry) => entry.promotionId === "promo-rivet-expiring",
							)?.status;
						},
						{ timeout: 5_000, interval: 25 },
					)
					.toBe("expired");
			} finally {
				await conn.dispose();
			}
		} finally {
			await registry.shutdown();
			await engine.stop();
		}
	}, 20_000);

	it("rejects unvalidated promotion gate open input at the Rivet boundary", async (testCtx) => {
		const engine = await startLocalRivetTestEngine(
			"hobo-cd-rivet-test-engine-",
		);
		const registry = createCdPromotionGateRegistry({
			endpoint: engine.endpoint,
			token: engine.token,
			httpHost: engine.httpHost,
			httpPort: engine.httpPort,
			startEngine: false,
			noWelcome: true,
			shutdown: { gracePeriodMs: 2_000, disableSignalHandlers: true },
		});
		try {
			const { client } = await setupTest(testCtx, registry);
			const conn = client.promotionGate.getOrCreate(["yard-invalid"]).connect();
			const gateRejectedByRivetSchema = {
				promotionId: "",
				campId: "",
				freightDigest: "",
				deadlineMs: -1,
			} as never;
			await expect(conn.openGate(gateRejectedByRivetSchema)).rejects.toThrow();
			await conn.dispose();
		} finally {
			await engine.stop();
		}
	});

	it("persists pull-based CD watches in RivetKit SQLite, broadcasts events, guards premature expiry, and times out via setupTest", async (testCtx) => {
		const engine = await startLocalRivetTestEngine(
			"hobo-cd-rivet-test-engine-",
		);
		const registry = createCdPullWatchRegistry({
			endpoint: engine.endpoint,
			token: engine.token,
			httpHost: engine.httpHost,
			httpPort: engine.httpPort,
			startEngine: false,
			noWelcome: true,
			shutdown: { gracePeriodMs: 2_000, disableSignalHandlers: true },
		});

		try {
			const { client } = await setupTest(testCtx, registry);
			const watchActor = client.pullWatch.getOrCreate(["stage-prod"]);
			const conn = watchActor.connect();
			const receivedEvents: CdPullWatchEvent[] = [];
			conn.on("pullWatchUpdated", (payload: CdPullWatchEvent) => {
				receivedEvents.push(payload);
			});

			try {
				const registered = await conn.registerWatch({
					deliveryRunId: "run-rivet-pr-1",
					stageId: "prod",
					flowTarget: "gitops-primary",
					watchKind: "pull-request",
					targetRef: "pr-42",
					deadlineMs: 10_000,
				});
				expect(registered.status).toBe("watching");

				const deduped = await conn.registerWatch({
					deliveryRunId: "run-rivet-pr-1",
					stageId: "other-stage",
					flowTarget: "gitops-primary",
					watchKind: "pull-request",
					targetRef: "pr-99",
					deadlineMs: 10_000,
				});
				expect(deduped.stageId).toBe("prod");

				const resolved = await conn.recordObservation({
					deliveryRunId: "run-rivet-pr-1",
					watchKind: "pull-request",
					status: "pr-merged",
					revision: "merge-sha-42",
					summary: "pull-request-merged",
				});
				expect(resolved?.status).toBe("pr-merged");
				expect(resolved?.revision).toBe("merge-sha-42");

				const convergenceWatch = await conn.registerWatch({
					deliveryRunId: "run-rivet-pr-1",
					stageId: "prod",
					flowTarget: "gitops-primary",
					watchKind: "convergence",
					targetRef: "merge-sha-42",
					deadlineMs: 10_000,
				});
				expect(convergenceWatch.watchKind).toBe("convergence");
				expect(convergenceWatch.status).toBe("watching");

				await expect(
					conn.recordObservation({
						deliveryRunId: "run-rivet-pr-1",
						watchKind: "convergence",
						status: "pr-merged",
						revision: "merge-sha-42",
						summary: "wrong-kind-status",
					}),
				).rejects.toThrow();

				const convergedWatch = await conn.recordObservation({
					deliveryRunId: "run-rivet-pr-1",
					watchKind: "convergence",
					status: "converged",
					revision: "merge-sha-42",
					summary: "argo-synced-and-healthy",
				});
				expect(convergedWatch?.status).toBe("converged");

				await expect(
					conn.registerWatch({
						deliveryRunId: "run-rivet-bad-deadline",
						stageId: "prod",
						flowTarget: "gitops-primary",
						watchKind: "convergence",
						targetRef: "merge-sha-42",
						deadlineMs: -1,
					}),
				).rejects.toThrow();

				await vi.waitFor(() => {
					expect(
						receivedEvents.some(
							(entry) =>
								entry.action === "resolved" &&
								entry.watch.deliveryRunId === "run-rivet-pr-1" &&
								entry.watch.watchKind === "convergence",
						),
					).toBe(true);
				});

				await conn.registerWatch({
					deliveryRunId: "run-rivet-premature",
					stageId: "prod",
					flowTarget: "gitops-primary",
					watchKind: "convergence",
					targetRef: "merge-sha-42",
					deadlineMs: 60_000,
				});
				const premature = await conn.expireWatch({
					deliveryRunId: "run-rivet-premature",
					watchKind: "convergence",
				});
				expect(premature.expired).toBe(false);

				await conn.registerWatch({
					deliveryRunId: "run-rivet-timeout",
					stageId: "prod",
					flowTarget: "gitops-primary",
					watchKind: "convergence",
					targetRef: "merge-sha-99",
					deadlineMs: 60,
				});

				await expect
					.poll(
						async () => {
							const watches = await conn.listWatches();
							return watches.find(
								(entry) =>
									entry.deliveryRunId === "run-rivet-timeout" &&
									entry.watchKind === "convergence",
							)?.status;
						},
						{ timeout: 5_000, interval: 25 },
					)
					.toBe("timed-out");
			} finally {
				await conn.dispose();
			}
		} finally {
			await registry.shutdown();
			await engine.stop();
		}
	}, 20_000);
});
