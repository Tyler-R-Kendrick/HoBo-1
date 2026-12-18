import { rmSync } from "node:fs";
import type { PoolHost } from "@alchemy.run/rivet/Host";
import {
	ExternalRunnerId,
	JobDispatchId,
	NonNegativeMicros,
	PayerId,
	PositiveConcurrency,
	RunnerBackend,
	RunnerLabel,
	RunnerPoolId,
	SlotId,
} from "@hobo/iac-alchemy/domain/ci";
import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import { setupTest } from "rivetkit/test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hostedObjectNames } from "../../../../../../test/rivet-domain-host.js";
import {
	type CiStationLeaseEvent,
	createCiFleetRivetLayer,
	createCiStationLeaseRegistry,
} from "../src/host/ci.js";
import { startLocalRivetTestEngine } from "./support/rivet-test-engine.js";

const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

const LOCAL_POOL = {
	poolId: RunnerPoolId.make("local-devbox"),
	tier: "local" as const,
	role: "primary" as const,
	runnerLabel: RunnerLabel.make("hobo-local-host"),
	concurrency: PositiveConcurrency.make(2),
	costPerMinuteMicros: NonNegativeMicros.make(0),
	payer: PayerId.make("local"),
	payerBudgetMicros: null,
	isolated: false,
	docker: true,
	publicRepositories: false,
};

const RunnerBackendStub = RunnerBackend.toLayer(
	Effect.succeed({
		provisionRunner: ({ slotId }) =>
			Effect.succeed({
				externalRunnerId: ExternalRunnerId.make(`runner-${slotId}`),
			}),
		releaseRunner: () => Effect.succeed({ released: true }),
	}),
);

describe("@hobo/iac-alchemy-rivet/host/ci Rivet hosting (InMemory, HTTP, SQLite, Rivet)", () => {
	it("hosts CiFleet on a Rivet node", async () => {
		const buildLayer = (pool: Layer.Layer<PoolHost>) =>
			createCiFleetRivetLayer({
				name: "CiFleet",
				main: import.meta.url,
				pool,
				runnerBackend: RunnerBackendStub,
			});
		expect(await hostedObjectNames(buildLayer)).toEqual(["CiFleet"]);
	});

	it("persists CI leases in RivetKit SQLite, broadcasts events, and expires scheduled leases via setupTest", async (testCtx) => {
		const engine = await startLocalRivetTestEngine("hobo-rivet-test-engine-");
		const registry = createCiStationLeaseRegistry({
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
			const leaseActor = client.stationLease.getOrCreate(["station-rivet-1"]);
			const conn = leaseActor.connect();
			const receivedEvents: CiStationLeaseEvent[] = [];
			conn.on("leaseUpdated", (payload: CiStationLeaseEvent) => {
				receivedEvents.push(payload);
			});

			try {
				const acquired = await conn.acquireLease({
					slotId: SlotId.make("slot-rivet-1"),
					jobId: JobDispatchId.make("job-rivet-1"),
					poolId: LOCAL_POOL.poolId,
					tier: "local",
					reservedMicros: NonNegativeMicros.make(5_000),
					ttlMs: 10_000,
				});
				const deduped = await conn.acquireLease({
					slotId: SlotId.make("slot-rivet-duplicate"),
					jobId: JobDispatchId.make("job-rivet-1"),
					poolId: LOCAL_POOL.poolId,
					tier: "local",
					reservedMicros: NonNegativeMicros.make(5_000),
					ttlMs: 10_000,
				});
				expect(deduped.slotId).toBe(acquired.slotId);

				const completed = await conn.completeLease({
					slotId: SlotId.make("slot-rivet-1"),
					settledMicros: NonNegativeMicros.make(3_000),
				});
				expect(completed?.status).toBe("completed");
				expect(completed?.settledMicros).toBe(3_000);

				await vi.waitFor(() => {
					expect(
						receivedEvents.some(
							(entry) =>
								entry.action === "completed" &&
								entry.lease.slotId === "slot-rivet-1",
						),
					).toBe(true);
				});

				await conn.acquireLease({
					slotId: SlotId.make("slot-rivet-premature-expire"),
					jobId: JobDispatchId.make("job-rivet-premature-expire"),
					poolId: LOCAL_POOL.poolId,
					tier: "local",
					reservedMicros: NonNegativeMicros.make(1_000),
					ttlMs: 60_000,
				});
				const premature = await conn.expireLease(
					SlotId.make("slot-rivet-premature-expire"),
				);
				expect(premature.expired).toBe(false);

				const leaseWithNegativeReservedMicros = {
					slotId: SlotId.make("slot-rivet-bad-micros"),
					jobId: JobDispatchId.make("job-rivet-bad-micros"),
					poolId: LOCAL_POOL.poolId,
					tier: "local",
					reservedMicros: -1,
					ttlMs: 1_000,
				} as never;
				await expect(
					conn.acquireLease(leaseWithNegativeReservedMicros),
				).rejects.toThrow();

				await conn.acquireLease({
					slotId: SlotId.make("slot-rivet-expiring"),
					jobId: JobDispatchId.make("job-rivet-expiring"),
					poolId: LOCAL_POOL.poolId,
					tier: "local",
					reservedMicros: NonNegativeMicros.make(1_000),
					ttlMs: 60,
				});

				await expect
					.poll(
						async () => {
							const leases = await conn.listLeases();
							return leases.find(
								(entry) => entry.slotId === "slot-rivet-expiring",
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
});
