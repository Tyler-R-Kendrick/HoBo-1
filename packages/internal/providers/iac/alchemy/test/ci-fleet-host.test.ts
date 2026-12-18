import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Domain from "@alchemy.run/domain";
import { NodeHttpServer } from "@effect/platform-node";
import * as Effect from "effect/Effect";
import * as HttpServer from "effect/http/HttpServer";
import * as Layer from "effect/Layer";
import { afterEach, describe, expect, it } from "vitest";
import {
	CiFleetApi,
	ExternalRunnerId,
	JobDispatchId,
	NonNegativeCount,
	NonNegativeMicros,
	PayerId,
	PositiveConcurrency,
	PositiveMinutes,
	RunnerBackend,
	RunnerLabel,
	RunnerPoolId,
	StationId,
} from "../src/domain/ci/index.js";
import { readCheckpoint } from "../src/host/checkpoint.js";
import {
	createCiFleetInMemoryLayer,
	createCiFleetSqliteLayer,
} from "../src/host/ci/index.js";
import { createNodeSqliteDriver } from "./support/node-sqlite-driver.js";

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

describe("@hobo/iac-alchemy/host/ci portable hosting (InMemory, HTTP, SQLite)", () => {
	it("serves CiFleetApi in-process and over real HTTP transport via NodeHttpServer.layerTest + Domain.protocolHttp", async () => {
		const stationId = StationId.make("station-http-1");
		const jobId = JobDispatchId.make("job-http-1");

		const InMemoryWorld = createCiFleetInMemoryLayer(RunnerBackendStub);
		const inProcessCapacity = await Effect.runPromise(
			Effect.gen(function* () {
				const client = yield* CiFleetApi.clientInProcess;
				yield* client.ConfigureStationBudget({
					aggregateId: stationId,
					ceilingMicros: NonNegativeMicros.make(100_000),
				});
				const receipt = yield* client.RegisterRunnerPool({
					aggregateId: stationId,
					spec: LOCAL_POOL,
				});
				return yield* client.StationCapacityView.get(stationId, {
					atLeast: readCheckpoint(receipt),
				});
			}).pipe(Effect.scoped, Effect.provide(InMemoryWorld)),
		);
		expect(inProcessCapacity?.pools).toHaveLength(1);

		const ApiServer = Layer.unwrap(
			Effect.gen(function* () {
				const api = yield* CiFleetApi;
				return HttpServer.serve()(api.fetch);
			}),
		).pipe(
			Layer.provide(createCiFleetInMemoryLayer(RunnerBackendStub)),
			Layer.provideMerge(NodeHttpServer.layerTest),
		);

		const HttpWorld = Layer.provideMerge(Domain.protocolHttp(""), ApiServer);

		const httpResult = await Effect.runPromise(
			Effect.gen(function* () {
				const client = yield* CiFleetApi.client;
				yield* client.ConfigureStationBudget({
					aggregateId: stationId,
					ceilingMicros: NonNegativeMicros.make(100_000),
				});
				const poolReceipt = yield* client.RegisterRunnerPool({
					aggregateId: stationId,
					spec: LOCAL_POOL,
				});
				const observedReceipt = yield* client.ObserveJobDispatch({
					aggregateId: jobId,
					stationId,
					requirements: {
						minutes: PositiveMinutes.make(3),
						needsDocker: true,
						isolationRequired: false,
						publicRepository: false,
					},
					deadlineSeconds: null,
				});
				const capacity = yield* client.StationCapacityView.get(stationId, {
					atLeast: readCheckpoint(poolReceipt),
				});
				const audit = yield* client.RoutingAuditView.get(jobId, {
					atLeast: readCheckpoint(observedReceipt),
				});
				return { capacity, audit };
			}).pipe(Effect.scoped, Effect.provide(HttpWorld)),
		);

		expect(httpResult.capacity?.pools).toHaveLength(1);
		expect(httpResult.capacity?.pools[0]?.poolId).toBe(LOCAL_POOL.poolId);
		expect(httpResult.audit?._tag).not.toBe("Unobserved");
	});

	it("persists CiFleet state and materialized views across SQLite host restarts", async () => {
		const dir = mkdtempSync(join(tmpdir(), "hobo-ci-host-sqlite-"));
		tempDirs.push(dir);
		const dbPath = join(dir, "ci-fleet.sqlite");
		const stationId = StationId.make("station-sqlite-1");

		const first = createNodeSqliteDriver({ path: dbPath });
		try {
			const FirstWorld = createCiFleetSqliteLayer(first, RunnerBackendStub);
			await Effect.runPromise(
				Effect.gen(function* () {
					const client = yield* CiFleetApi.clientInProcess;
					yield* client.ConfigureStationBudget({
						aggregateId: stationId,
						ceilingMicros: NonNegativeMicros.make(80_000),
					});
					const receipt = yield* client.RegisterRunnerPool({
						aggregateId: stationId,
						spec: LOCAL_POOL,
					});
					yield* client.StationCapacityView.get(stationId, {
						atLeast: readCheckpoint(receipt),
					});
				}).pipe(Effect.scoped, Effect.provide(FirstWorld)),
			);
		} finally {
			first.close();
		}

		const reopened = createNodeSqliteDriver({ path: dbPath });
		try {
			const ReopenedWorld = createCiFleetSqliteLayer(
				reopened,
				RunnerBackendStub,
			);
			const capacity = await Effect.runPromise(
				Effect.gen(function* () {
					const client = yield* CiFleetApi.clientInProcess;
					return yield* client.StationCapacityView.get(stationId);
				}).pipe(Effect.scoped, Effect.provide(ReopenedWorld)),
			);

			expect(capacity).not.toBeNull();
			expect(capacity?.ceilingMicros).toBe(NonNegativeMicros.make(80_000));
			expect(capacity?.pools).toHaveLength(1);
			expect(capacity?.pools[0]?.activeJobs).toBe(NonNegativeCount.make(0));
		} finally {
			reopened.close();
		}
	});
});
