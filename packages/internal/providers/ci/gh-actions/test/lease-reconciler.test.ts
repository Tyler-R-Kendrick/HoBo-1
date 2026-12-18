import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import {
	AccountSchema,
	type Configuration,
	ConfigurationSchema,
	ConfigurationStateSchema,
	ConnectionSchema,
	JobSchema,
	type Lease,
	LeaseSchema,
	OfferSchema,
} from "@hobo/ci-core";
import { SqliteCiStore } from "@hobo/ci-core/sqlite";
import { describe, expect, it, vi } from "vitest";
import type { GithubTransport } from "../src/github.js";
import * as githubModule from "../src/github.js";
import { waitForIsolatedWorkerDrain } from "../src/isolated-worker/daemon-shutdown.js";
import type { DockerContainer } from "../src/isolated-worker/docker-driver.js";
import {
	createWorkerLeaseReconciler,
	type WorkerLeaseReconciliationStore,
} from "../src/isolated-worker/lease-reconciler.js";
import { createWorkerMemoryAdmission } from "../src/isolated-worker/memory-admission.js";
import { resolveWorkerMemoryConfig } from "../src/isolated-worker/memory-classes.js";
import { createOrphanJobTracker } from "../src/isolated-worker/orphan-jobs.js";
import { githubCiProviders } from "../src/provider-contracts.js";

const NOW = Date.parse("2026-11-04T12:00:00.000Z");
const configuration: Configuration = create(ConfigurationSchema, {
	accounts: [
		create(AccountSchema, {
			id: "customer",
			maxRuntimeMinutes: 30,
			startupMinutes: 5,
			offers: [
				create(OfferSchema, {
					id: "box",
					provider: "hobo-box-worker",
					providerAccountId: "worker-a",
					backend: "isolated-container",
					enabled: true,
					runsOn: "hobo-isolated-worker",
					concurrency: 3,
					observedAt: "2026-11-01T00:00:00.000Z",
					validUntil: "2026-12-31T23:59:59.000Z",
					sourceUrl: "https://example.test/box-evidence",
					bridgeAcknowledged: true,
				}),
			],
		}),
	],
	connections: [
		create(ConnectionSchema, {
			accountId: "customer",
			repository: "Org/Repo",
			repositoryId: 101,
			installationId: 10,
			runnerGroupId: 1,
			isolatedOnly: true,
			acceptAllMatchingRepositoryJobs: true,
			trustedRepositoryAcknowledged: true,
			publicRepositoryAcknowledged: true,
		}),
	],
});

function staleLease(id: string, jobId: number): Lease {
	return create(LeaseSchema, {
		id,
		accountId: "customer",
		offerId: "box",
		provider: "hobo-box-worker",
		jobId,
		originalRunId: 900,
		runAttempt: 1,
		repositoryId: 101,
		repository: "Org/Repo",
		installationId: 10,
		state: "running",
		runnerName: `hobo-${id}`,
		sandboxName: `hobo-${id}`,
		sandboxSessionId: id.replaceAll("-", "").padEnd(64, "0"),
		createdAt: "2026-11-04T11:00:00.000Z",
		memoryClass: "heavy",
		memoryMb: 6_144,
	});
}

function storeWith(leases: Lease[]): WorkerLeaseReconciliationStore {
	const active = leases;
	return {
		activeLeases: async () => active,
		configuration: async () =>
			create(ConfigurationStateSchema, { revision: 1, configuration }),
		get: async (id) => active.find((lease) => lease.id === id),
		abortIsolatedAndRequeue: vi.fn(async (id: string) => {
			const index = active.findIndex((lease) => lease.id === id);
			if (index >= 0) active.splice(index, 1);
		}),
	};
}

describe("worker lease reconciliation", () => {
	it("retries settlement of a confirmed stopped container even when inventory is empty", async () => {
		const lease = staleLease("00000000-0000-4000-8000-000000000001", 1);
		lease.state = "uncertain";
		lease.sandboxStage = "stopped";
		const active = [lease];
		const store = storeWith(active);
		const settleExited = vi.fn(async () => {
			active.splice(0, 1);
		});
		const reconciler = createWorkerLeaseReconciler({
			store,
			docker: { list: vi.fn(async () => []), stop: vi.fn(), remove: vi.fn() },
			workerAccountId: "worker-a",
			workerMemoryMb: 6_144,
			now: () => NOW,
			settleExited,
		});
		const result = await reconciler.reconcile();
		expect(settleExited).toHaveBeenCalledWith(lease);
		expect(result.liveLeaseIds.has(lease.id)).toBe(false);
		expect(store.abortIsolatedAndRequeue).not.toHaveBeenCalled();
	});

	it("retains a stopped lease when no settlement callback is available", async () => {
		const lease = staleLease("00000000-0000-4000-8000-000000000001", 1);
		lease.state = "uncertain";
		lease.sandboxStage = "stopped";
		const store = storeWith([lease]);
		const reconciler = createWorkerLeaseReconciler({
			store,
			docker: { list: vi.fn(async () => []), stop: vi.fn(), remove: vi.fn() },
			workerAccountId: "worker-a",
			workerMemoryMb: 6_144,
			now: () => NOW,
		});

		expect(
			(await reconciler.reconcile({ draining: true })).liveLeaseIds.has(
				lease.id,
			),
		).toBe(true);
		expect(store.abortIsolatedAndRequeue).not.toHaveBeenCalled();
	});

	it.each(["uncertain", "dispatching"] as const)(
		"asks the owning host to retire a uniquely observed unregistered %s create",
		async (state) => {
			const lease = staleLease("00000000-0000-4000-8000-000000000001", 1);
			lease.state = state;
			lease.sandboxStage = "creating";
			lease.sandboxSessionId = "";
			const active = [lease];
			const store = storeWith(active);
			const settleExited = vi.fn(async () => {
				active.splice(0, 1);
			});
			const reconciler = createWorkerLeaseReconciler({
				store,
				docker: {
					list: vi.fn(async () => [
						{
							name: lease.sandboxName,
							containerId: "observed-id",
							state: "running" as const,
						},
					]),
					stop: vi.fn(),
					remove: vi.fn(),
				},
				workerAccountId: "worker-a",
				workerMemoryMb: 6_144,
				now: () => NOW,
				settleExited,
			});
			const result = await reconciler.reconcile();
			expect(settleExited).toHaveBeenCalledWith(lease);
			expect(result.liveLeaseIds.has(lease.id)).toBe(false);
			expect(store.abortIsolatedAndRequeue).not.toHaveBeenCalled();
		},
	);

	it.each(["uncertain", "dispatching"] as const)(
		"retains %s holds when the container identity is ambiguous or retirement fails",
		async (state) => {
			const lease = staleLease("00000000-0000-4000-8000-000000000001", 1);
			lease.state = state;
			lease.sandboxStage = "creating";
			lease.sandboxSessionId = "";
			const store = storeWith([lease]);
			const candidate = {
				name: lease.sandboxName,
				containerId: "observed-id",
				state: "running",
			} as const;
			const list = vi.fn(async () => [candidate, candidate]);
			const settleExited = vi.fn(async () => {
				throw new Error("stop unconfirmed");
			});
			const reconciler = createWorkerLeaseReconciler({
				store,
				docker: { list, stop: vi.fn(), remove: vi.fn() },
				workerAccountId: "worker-a",
				workerMemoryMb: 6_144,
				now: () => NOW,
				settleExited,
			});
			expect((await reconciler.reconcile()).liveLeaseIds.has(lease.id)).toBe(
				true,
			);
			expect(settleExited).not.toHaveBeenCalled();
			list.mockResolvedValue([candidate]);
			expect((await reconciler.reconcile()).liveLeaseIds.has(lease.id)).toBe(
				true,
			);
			expect(settleExited).toHaveBeenCalledOnce();
			expect(store.abortIsolatedAndRequeue).not.toHaveBeenCalled();
		},
	);

	it.each(["uncertain", "dispatching"] as const)(
		"retains a missing %s create even after the grace period and during drain",
		async (state) => {
			const lease = staleLease("00000000-0000-4000-8000-000000000001", 1);
			lease.state = state;
			lease.sandboxStage = "creating";
			lease.sandboxSessionId = "";
			const store = storeWith([lease]);
			const reconciler = createWorkerLeaseReconciler({
				store,
				docker: { list: vi.fn(async () => []), stop: vi.fn(), remove: vi.fn() },
				workerAccountId: "worker-a",
				workerMemoryMb: 6_144,
				orphanGraceMs: 1_000,
				now: () => NOW,
			});

			expect((await reconciler.reconcile()).liveLeaseIds.has(lease.id)).toBe(
				true,
			);
			expect(
				(await reconciler.reconcile({ draining: true })).liveLeaseIds.has(
					lease.id,
				),
			).toBe(true);
			expect(store.abortIsolatedAndRequeue).not.toHaveBeenCalled();
		},
	);

	it("does not fence a recent or locally in-flight create", async () => {
		const lease = staleLease("00000000-0000-4000-8000-000000000001", 1);
		lease.state = "dispatching";
		lease.sandboxStage = "creating";
		lease.sandboxSessionId = "";
		lease.dispatchingAt = new Date(NOW - 500).toISOString();
		const store = storeWith([lease]);
		const settleExited = vi.fn(async () => undefined);
		let clock = NOW;
		let protectedIds = new Set<string>();
		const reconciler = createWorkerLeaseReconciler({
			store,
			docker: {
				list: vi.fn(async () => [
					{
						name: lease.sandboxName,
						containerId: "observed-id",
						state: "running" as const,
					},
				]),
				stop: vi.fn(),
				remove: vi.fn(),
			},
			workerAccountId: "worker-a",
			workerMemoryMb: 6_144,
			orphanGraceMs: 1_000,
			now: () => clock,
			settleExited,
			protectedLeaseIds: () => protectedIds,
		});
		await reconciler.reconcile();
		clock += 2_000;
		await reconciler.reconcile();
		expect(settleExited).not.toHaveBeenCalled();
		clock = NOW + 5 * 60_000;
		protectedIds = new Set([lease.id]);
		await reconciler.reconcile();
		expect(settleExited).not.toHaveBeenCalled();
		protectedIds.clear();
		await reconciler.reconcile();
		expect(settleExited).toHaveBeenCalledOnce();
	});

	it.each(["dispatching", "uncertain"] as const)(
		"retains an inconsistent %s create when inventory is missing",
		async (state) => {
			const lease = staleLease("00000000-0000-4000-8000-000000000001", 1);
			lease.state = state;
			lease.sandboxStage = "creating";
			lease.sandboxSessionId = "";
			lease.hostRunId = 42;
			const store = storeWith([lease]);
			const settleExited = vi.fn();
			const reconciler = createWorkerLeaseReconciler({
				store,
				docker: { list: vi.fn(async () => []), stop: vi.fn(), remove: vi.fn() },
				workerAccountId: "worker-a",
				workerMemoryMb: 6_144,
				orphanGraceMs: 1_000,
				now: () => NOW,
				settleExited,
			});
			expect(
				(await reconciler.reconcile({ draining: true })).liveLeaseIds.has(
					lease.id,
				),
			).toBe(true);
			expect(settleExited).not.toHaveBeenCalled();
			expect(store.abortIsolatedAndRequeue).not.toHaveBeenCalled();
		},
	);

	it("releases leaked memory when no job containers remain and admits the next job", async () => {
		const active = [
			staleLease("00000000-0000-4000-8000-000000000001", 1),
			staleLease("00000000-0000-4000-8000-000000000002", 2),
		];
		const store = storeWith(active);
		const log = vi.fn();
		const reconciler = createWorkerLeaseReconciler({
			store,
			docker: {
				list: vi.fn(async () => []),
				stop: vi.fn(async () => undefined),
				remove: vi.fn(async () => undefined),
			},
			workerAccountId: "worker-a",
			workerMemoryMb: 6_144,
			orphanGraceMs: 1_000,
			now: () => NOW,
			log,
		});
		const admission = createWorkerMemoryAdmission(
			resolveWorkerMemoryConfig(
				{ HOBO_CI_WORKER_MEMORY_BUDGET_MB: "13954" },
				{ totalMemoryMb: 32_768, trunkSlots: 0 },
			),
		);
		const request = {
			jobId: 3,
			memoryClass: "light",
			memoryMb: 3_072,
			rank: 1,
			generalLeaseIds: new Set(active.map((lease) => lease.id)),
			trunkLeaseIds: new Set<string>(),
		} as const;
		expect(admission.admit({ ...request, activeLeases: active }).admitted).toBe(
			false,
		);

		const result = await reconciler.reconcile();

		expect(active).toEqual([]);
		expect(result.liveLeaseIds.size).toBe(0);
		expect(
			admission.admit({
				...request,
				generalLeaseIds: new Set<string>(),
				trunkLeaseIds: new Set<string>(),
				activeLeases: active,
			}).admitted,
		).toBe(true);
		expect(log).toHaveBeenCalledTimes(3);
		expect(log).toHaveBeenCalledWith(
			"hobo_ci_lease_orphan_released",
			expect.objectContaining({
				leaseId: "00000000-0000-4000-8000-000000000001",
				jobId: 1,
				runId: 900,
				state: "running",
				reason: "container-missing",
				ageMs: 3_600_000,
				memoryMb: 6_144,
			}),
		);
	});

	it("enqueues a missing-container orphan by actual job for a registered runner", async () => {
		const registered = staleLease("00000000-0000-4000-8000-000000000001", 1);
		registered.runnerId = 42;
		registered.actualJobId = 200;
		const unregistered = staleLease("00000000-0000-4000-8000-000000000002", 2);
		const active = [registered, unregistered];
		const store = storeWith(active);
		const onOrphanJob = vi.fn();
		const reconciler = createWorkerLeaseReconciler({
			store,
			docker: {
				list: vi.fn(async () => []),
				stop: vi.fn(async () => undefined),
				remove: vi.fn(async () => undefined),
			},
			workerAccountId: "worker-a",
			workerMemoryMb: 6_144,
			now: () => NOW,
			onOrphanJob,
		});

		await reconciler.reconcile();

		expect(onOrphanJob).toHaveBeenCalledOnce();
		expect(onOrphanJob).toHaveBeenCalledWith({
			repository: "Org/Repo",
			installationId: 10,
			runId: 900,
			jobId: 200,
			runnerId: 42,
			runnerName: registered.runnerName,
			detectedAtMs: NOW,
		});
	});

	it("sweeps an active lease's in-progress job without a container and releases it after the grace", async () => {
		let clock = NOW;
		const lease = staleLease("00000000-0000-4000-8000-000000000001", 100);
		lease.runnerId = 42;
		lease.actualJobId = 200;
		const store = storeWith([lease]);
		const calls: string[] = [];
		const github: GithubTransport = {
			request: async (_installationId, path, method = "GET") => {
				calls.push(`${method} ${path}`);
				if (path.endsWith("/actions/jobs/200"))
					return Response.json({
						id: 200,
						run_id: 900,
						status: "in_progress",
						labels: ["hobo"],
						runner_name: lease.runnerName,
						run_attempt: 1,
					});
				if (method === "DELETE") return new Response(null, { status: 422 });
				if (path.endsWith("/force-cancel"))
					return new Response(null, { status: 202 });
				if (path.endsWith("/actions/runs/900"))
					return Response.json({
						id: 900,
						run_attempt: 1,
						event: "pull_request",
						head_sha: "a".repeat(40),
						head_branch: "branch",
						path: ".github/workflows/ci.yml",
						display_title: "CI",
						status: "in_progress",
						conclusion: null,
						run_started_at: "2026-11-04T11:00:00.000Z",
						updated_at: "2026-11-04T12:00:00.000Z",
						actor: { id: 1 },
						repository: { id: 101, private: false },
						head_repository: { id: 101 },
						pull_requests: [],
					});
				return new Response(null, { status: 500 });
			},
		};
		const log = vi.fn();
		const tracker = createOrphanJobTracker({
			github,
			now: () => clock,
			log,
		});
		const list = vi.fn(async () => []);
		const reconciler = createWorkerLeaseReconciler({
			store,
			docker: {
				list,
				stop: vi.fn(async () => undefined),
				remove: vi.fn(async () => undefined),
			},
			workerAccountId: "worker-a",
			workerMemoryMb: 6_144,
			now: () => clock,
			onOrphanJob: tracker.enqueue,
		});

		await reconciler.reconcile();
		await tracker.reconcile();
		expect(calls).toEqual(["GET /repos/Org/Repo/actions/jobs/200"]);

		clock += 60_000;
		await reconciler.reconcile();
		await tracker.reconcile();

		expect(calls).toContain("DELETE /repos/Org/Repo/actions/runners/42");
		expect(calls).toContain(
			"POST /repos/Org/Repo/actions/runs/900/force-cancel",
		);
		expect(calls.some((call) => call.includes("/jobs/100"))).toBe(false);
		expect(list).toHaveBeenCalledTimes(2);
		expect(
			log.mock.calls.filter(
				([event]) => event === "hobo_ci_orphan_job_detected",
			),
		).toHaveLength(1);
	});

	it("sweep ignores runners not named for this worker's leases", async () => {
		const wrongName = staleLease("00000000-0000-4000-8000-000000000001", 100);
		wrongName.runnerId = 42;
		wrongName.actualJobId = 200;
		wrongName.runnerName = "hobo-someone-else";
		const otherWorker = staleLease("00000000-0000-4000-8000-000000000002", 101);
		otherWorker.runnerId = 43;
		otherWorker.actualJobId = 201;
		otherWorker.offerId = "other-box";
		const store = storeWith([wrongName, otherWorker]);
		const onOrphanJob = vi.fn();
		const reconciler = createWorkerLeaseReconciler({
			store,
			docker: {
				list: vi.fn(async () => []),
				stop: vi.fn(async () => undefined),
				remove: vi.fn(async () => undefined),
			},
			workerAccountId: "worker-a",
			workerMemoryMb: 6_144,
			now: () => NOW,
			onOrphanJob,
		});

		await reconciler.reconcile();

		expect(onOrphanJob).not.toHaveBeenCalled();
	});

	it("sweep does not enqueue while the lease container is running", async () => {
		const lease = staleLease("00000000-0000-4000-8000-000000000001", 100);
		lease.runnerId = 42;
		lease.actualJobId = 200;
		const store = storeWith([lease]);
		const onOrphanJob = vi.fn();
		const container: DockerContainer = {
			name: lease.sandboxName,
			containerId: lease.sandboxSessionId,
			state: "running",
		};
		const reconciler = createWorkerLeaseReconciler({
			store,
			docker: {
				list: vi.fn(async () => [container]),
				stop: vi.fn(async () => undefined),
				remove: vi.fn(async () => undefined),
			},
			workerAccountId: "worker-a",
			workerMemoryMb: 6_144,
			now: () => NOW,
			onOrphanJob,
		});

		await reconciler.reconcile();

		expect(onOrphanJob).not.toHaveBeenCalled();
	});

	it("stops a running container past its hobo.ci/timeout-ms budget", async () => {
		const lease = staleLease("00000000-0000-4000-8000-000000000001", 100);
		lease.runnerId = 42;
		lease.actualJobId = 200;
		const store = storeWith([lease]);
		const createdAtMs = NOW - 70 * 60_000;
		const container: DockerContainer = {
			name: lease.sandboxName,
			containerId: lease.sandboxSessionId,
			state: "running",
			createdAtMs,
			timeoutMs: 65 * 60_000,
		};
		const stop = vi.fn(async () => undefined);
		const remove = vi.fn(async () => undefined);
		const settleExited = vi.fn(async () => undefined);
		const log = vi.fn();
		const reconciler = createWorkerLeaseReconciler({
			store,
			docker: {
				list: vi.fn(async () => [container]),
				stop,
				remove,
			},
			workerAccountId: "worker-a",
			workerMemoryMb: 6_144,
			now: () => NOW,
			settleExited,
			log,
		});

		await reconciler.reconcile();

		expect(stop).toHaveBeenCalledWith(container.name, container.containerId);
		expect(remove).toHaveBeenCalledWith(container.name, container.containerId);
		expect(settleExited).toHaveBeenCalledWith(lease);
		expect(log).toHaveBeenCalledWith("hobo_ci_container_timeout_enforced", {
			leaseId: lease.id,
			jobId: lease.jobId,
			name: container.name,
			timeoutMs: container.timeoutMs,
			declaredTimeoutMs: container.timeoutMs,
		});
	});

	it("settles an exited container without enqueueing an orphan", async () => {
		const active = [staleLease("00000000-0000-4000-8000-000000000001", 1)];
		const lease = active[0];
		if (!lease) throw new Error("fixture lease");
		lease.runnerId = 42;
		lease.actualJobId = 200;
		const store = storeWith(active);
		const onOrphanJob = vi.fn();
		const settleExited = vi.fn(async (settled: Lease) => {
			active.splice(
				active.findIndex((entry) => entry.id === settled.id),
				1,
			);
		});
		const reconciler = createWorkerLeaseReconciler({
			store,
			docker: {
				list: vi.fn(async () => [
					{
						name: "hobo-00000000-0000-4000-8000-000000000001",
						containerId: "a".repeat(64),
						state: "exited" as const,
					},
				]),
				stop: vi.fn(async () => undefined),
				remove: vi.fn(async () => undefined),
			},
			workerAccountId: "worker-a",
			workerMemoryMb: 6_144,
			now: () => NOW,
			settleExited,
			onOrphanJob,
		});

		const result = await reconciler.reconcile();

		expect(settleExited).toHaveBeenCalledWith(lease);
		expect(onOrphanJob).not.toHaveBeenCalled();
		expect(result.liveLeaseIds.size).toBe(0);
	});

	it("enqueues a dead container by actual job", async () => {
		const active = [staleLease("00000000-0000-4000-8000-000000000001", 100)];
		const lease = active[0];
		if (!lease) throw new Error("fixture lease");
		lease.runnerId = 42;
		lease.actualJobId = 200;
		const store = storeWith(active);
		const onOrphanJob = vi.fn();
		const container: DockerContainer = {
			name: lease.sandboxName,
			containerId: lease.sandboxSessionId,
			state: "dead",
		};
		const reconciler = createWorkerLeaseReconciler({
			store,
			docker: {
				list: vi.fn(async () => [container]),
				stop: vi.fn(async () => undefined),
				remove: vi.fn(async () => undefined),
			},
			workerAccountId: "worker-a",
			workerMemoryMb: 6_144,
			now: () => NOW,
			settleExited: async () => {
				active.splice(0, 1);
			},
			onOrphanJob,
		});

		await reconciler.reconcile();

		expect(onOrphanJob).toHaveBeenCalledOnce();
		expect(onOrphanJob).toHaveBeenCalledWith(
			expect.objectContaining({ jobId: 200, runnerId: 42 }),
		);
	});

	it("leaves a running worker container that has no lease until it exits", async () => {
		const store = storeWith([]);
		const stop = vi.fn(async () => undefined);
		const remove = vi.fn(async () => undefined);
		const reconciler = createWorkerLeaseReconciler({
			store,
			docker: {
				list: vi.fn(async () => [
					{
						name: "hobo-00000000-0000-4000-8000-000000000099",
						containerId: "c".repeat(64),
						state: "running" as const,
						createdAtMs: NOW,
					},
				]),
				stop,
				remove,
			},
			workerAccountId: "worker-a",
			workerMemoryMb: 6_144,
			now: () => NOW,
		});

		await reconciler.reconcile();

		expect(stop).not.toHaveBeenCalled();
		expect(remove).not.toHaveBeenCalled();
	});

	it("keeps a lease whose container is running", async () => {
		const lease = staleLease("00000000-0000-4000-8000-000000000001", 1);
		const active = [lease];
		const store = storeWith(active);
		const remove = vi.fn(async () => undefined);
		const reconciler = createWorkerLeaseReconciler({
			store,
			docker: {
				list: vi.fn(async () => [
					{
						name: lease.sandboxName,
						containerId: lease.sandboxSessionId,
						state: "running" as const,
					},
				]),
				stop: vi.fn(async () => undefined),
				remove,
			},
			workerAccountId: "worker-a",
			workerMemoryMb: 6_144,
			now: () => NOW,
		});

		const result = await reconciler.reconcile();

		expect(active).toEqual([lease]);
		expect(result.liveLeaseIds).toEqual(new Set([lease.id]));
		expect(store.abortIsolatedAndRequeue).not.toHaveBeenCalled();
		expect(remove).not.toHaveBeenCalled();
	});

	it("keeps a dispatching lease inside its grace and releases it after the grace", async () => {
		let clock = NOW;
		const lease = staleLease("00000000-0000-4000-8000-000000000001", 1);
		lease.state = "dispatching";
		lease.sandboxName = "";
		lease.sandboxSessionId = "";
		lease.createdAt = new Date(NOW - 20 * 60_000).toISOString();
		lease.dispatchingAt = new Date(NOW - 500).toISOString();
		const active = [lease];
		const store = storeWith(active);
		const reconciler = createWorkerLeaseReconciler({
			store,
			docker: {
				list: vi.fn(async () => []),
				stop: vi.fn(async () => undefined),
				remove: vi.fn(async () => undefined),
			},
			workerAccountId: "worker-a",
			workerMemoryMb: 6_144,
			orphanGraceMs: 1_000,
			now: () => clock,
		});

		await reconciler.reconcile();
		expect(active).toEqual([lease]);
		expect(store.abortIsolatedAndRequeue).not.toHaveBeenCalled();

		clock += 501;
		await reconciler.reconcile();
		expect(active).toEqual([]);
		expect(store.abortIsolatedAndRequeue).toHaveBeenCalledTimes(1);
	});

	it("releases nothing when Docker inventory fails", async () => {
		const lease = staleLease("00000000-0000-4000-8000-000000000001", 1);
		const active = [lease];
		const store = storeWith(active);
		const log = vi.fn();
		const remove = vi.fn(async () => undefined);
		const reconciler = createWorkerLeaseReconciler({
			store,
			docker: {
				list: vi.fn(async () => {
					throw new Error("docker ps timed out");
				}),
				stop: vi.fn(async () => undefined),
				remove,
			},
			workerAccountId: "worker-a",
			workerMemoryMb: 6_144,
			now: () => NOW,
			log,
		});

		const result = await reconciler.reconcile({ draining: true });

		expect(result).toMatchObject({
			inventoryKnown: false,
			liveLeaseIds: new Set([lease.id]),
		});
		expect(result.inUseMemoryMb).toBeGreaterThanOrEqual(0);
		expect(active).toEqual([lease]);
		expect(store.abortIsolatedAndRequeue).not.toHaveBeenCalled();
		expect(remove).not.toHaveBeenCalled();
		expect(log).toHaveBeenCalledWith("hobo_ci_lease_reconciliation_failed", {
			message: "docker ps timed out",
		});
	});

	it("drains immediately when no lease has a live container", async () => {
		const lease = staleLease("00000000-0000-4000-8000-000000000001", 1);
		lease.state = "dispatching";
		lease.sandboxName = "";
		lease.sandboxSessionId = "";
		lease.createdAt = new Date(NOW - 20 * 60_000).toISOString();
		lease.dispatchingAt = new Date(NOW).toISOString();
		const active = [lease];
		const store = storeWith(active);
		const reconciler = createWorkerLeaseReconciler({
			store,
			docker: {
				list: vi.fn(async () => []),
				stop: vi.fn(async () => undefined),
				remove: vi.fn(async () => undefined),
			},
			workerAccountId: "worker-a",
			workerMemoryMb: 6_144,
			orphanGraceMs: 120_000,
			now: () => NOW,
		});
		let drainJobs = 1;
		const sleep = vi.fn(async () => undefined);
		const result = await waitForIsolatedWorkerDrain({
			inFlight: async () => drainJobs,
			reconcile: async () => {
				drainJobs = (await reconciler.reconcile({ draining: true }))
					.drainJobInFlight;
			},
			pollMs: 500,
			timeoutMs: 1_800_000,
			sleep,
			now: () => 0,
		});

		expect(result).toEqual({ drained: true, remaining: 0 });
		expect(active).toEqual([]);
		expect(sleep).not.toHaveBeenCalled();
	});

	it("keeps draining while a lease container is genuinely running", async () => {
		const lease = staleLease("00000000-0000-4000-8000-000000000001", 1);
		const active = [lease];
		const store = storeWith(active);
		const reconciler = createWorkerLeaseReconciler({
			store,
			docker: {
				list: vi.fn(async () => [
					{
						name: lease.sandboxName,
						containerId: lease.sandboxSessionId,
						state: "running" as const,
					},
				]),
				stop: vi.fn(async () => undefined),
				remove: vi.fn(async () => undefined),
			},
			workerAccountId: "worker-a",
			workerMemoryMb: 6_144,
			now: () => NOW,
		});
		let clock = 0;
		const sleep = vi.fn(async (ms: number) => {
			clock += ms;
		});
		const result = await waitForIsolatedWorkerDrain({
			inFlight: async () =>
				(await reconciler.reconcile({ draining: true })).liveLeaseIds.size,
			reconcile: async () => {
				await reconciler.reconcile({ draining: true });
			},
			pollMs: 500,
			timeoutMs: 1_000,
			sleep,
			now: () => clock,
		});

		expect(result).toEqual({ drained: false, remaining: 1 });
		expect(sleep).toHaveBeenCalled();
		expect(active).toEqual([lease]);
	});

	it("drops a reserved unlaunched lease when GitHub already finished the run", async () => {
		const lease = staleLease(
			"00000000-0000-4000-8000-000000000010",
			130_580_539_807,
		);
		lease.state = "reserved";
		lease.sandboxName = "";
		lease.sandboxSessionId = "";
		lease.runnerId = 42;
		lease.runnerName = `hobo-${lease.id}`;
		const active = [lease];
		const store = storeWith(active);
		const cancelStaleGithubLease = vi.fn(async (l: Lease) => {
			const index = active.findIndex((row) => row.id === l.id);
			if (index >= 0) active.splice(index, 1);
			return true;
		});
		vi.spyOn(githubModule, "getRun").mockResolvedValue({
			id: lease.originalRunId,
			run_attempt: 1,
			event: "pull_request",
			head_sha: "abc",
			head_branch: "cursor/plan-shard-fleet-admission-2c7b",
			path: ".github/workflows/ci.yml",
			display_title: "test",
			status: "completed",
			conclusion: "cancelled",
			updated_at: "2026-11-11T14:00:00.000Z",
			actor: { id: 1 },
			repository: { id: 101, private: true },
			head_repository: { id: 101 },
		});
		vi.spyOn(githubModule, "getJob").mockResolvedValue({
			id: lease.jobId,
			run_id: lease.originalRunId,
			status: "completed",
			labels: ["hobo"],
			runner_name: lease.runnerName,
			run_attempt: 1,
		});
		const reconciler = createWorkerLeaseReconciler({
			store,
			docker: {
				list: vi.fn(async () => []),
				stop: vi.fn(),
				remove: vi.fn(),
			},
			workerAccountId: "worker-a",
			workerMemoryMb: 6_144,
			github: {} as GithubTransport,
			cancelStaleGithubLease,
			now: () => NOW,
		});
		const result = await reconciler.reconcile();
		expect(result.liveLeaseIds.has(lease.id)).toBe(false);
		expect(cancelStaleGithubLease).toHaveBeenCalledWith(lease, "run-cancelled");
		expect(active).toEqual([]);
	});

	it("releases reserved drain holds after the no-container cap", async () => {
		const lease = staleLease("00000000-0000-4000-8000-000000000011", 2);
		lease.state = "reserved";
		lease.sandboxName = "";
		lease.sandboxSessionId = "";
		lease.runnerId = 99;
		const active = [lease];
		const store = storeWith(active);
		const cancelStaleGithubLease = vi.fn(async (l: Lease) => {
			const index = active.findIndex((row) => row.id === l.id);
			if (index >= 0) active.splice(index, 1);
			return true;
		});
		vi.spyOn(githubModule, "getRun").mockResolvedValue({
			id: lease.originalRunId,
			run_attempt: 1,
			event: "pull_request",
			head_sha: "abc",
			head_branch: "main",
			path: ".github/workflows/ci.yml",
			display_title: "test",
			status: "in_progress",
			conclusion: null,
			updated_at: "2026-11-11T14:00:00.000Z",
			actor: { id: 1 },
			repository: { id: 101, private: true },
			head_repository: { id: 101 },
		});
		vi.spyOn(githubModule, "getJob").mockResolvedValue({
			id: lease.jobId,
			run_id: lease.originalRunId,
			status: "queued",
			labels: ["hobo"],
			runner_name: lease.runnerName,
			run_attempt: 1,
		});
		const reconciler = createWorkerLeaseReconciler({
			store,
			docker: {
				list: vi.fn(async () => []),
				stop: vi.fn(),
				remove: vi.fn(),
			},
			workerAccountId: "worker-a",
			workerMemoryMb: 6_144,
			github: {} as GithubTransport,
			cancelStaleGithubLease,
			noContainerDrainMaxMs: 30_000,
			now: () => NOW,
		});
		const early = await reconciler.reconcile({
			draining: true,
			drainStartedAtMs: NOW,
		});
		expect(early.liveLeaseIds.has(lease.id)).toBe(true);
		expect(early.drainJobInFlight).toBe(0);
		const late = await reconciler.reconcile({
			draining: true,
			drainStartedAtMs: NOW - 31_000,
		});
		expect(late.liveLeaseIds.has(lease.id)).toBe(false);
		expect(cancelStaleGithubLease).toHaveBeenCalledWith(
			lease,
			"drain-no-container-cap",
		);
		expect(active).toEqual([]);
	});

	it("does not release a running lease with a missing container while draining", async () => {
		const lease = staleLease("00000000-0000-4000-8000-000000000002", 1);
		lease.state = "running";
		const active = [lease];
		const store = storeWith(active);
		const afterRelease = vi.fn(async () => undefined);
		const reconciler = createWorkerLeaseReconciler({
			store,
			docker: {
				list: vi.fn(async () => []),
				stop: vi.fn(async () => undefined),
				remove: vi.fn(async () => undefined),
			},
			workerAccountId: "worker-a",
			workerMemoryMb: 6_144,
			now: () => NOW,
			afterRelease,
		});
		const result = await reconciler.reconcile({ draining: true });
		expect(result.liveLeaseIds.has(lease.id)).toBe(true);
		expect(store.abortIsolatedAndRequeue).not.toHaveBeenCalled();
		expect(afterRelease).not.toHaveBeenCalled();
		expect(active).toEqual([lease]);
	});

	it("does not stop a running container with no createdAtMs", async () => {
		const stop = vi.fn(async () => undefined);
		const remove = vi.fn(async () => undefined);
		const reconciler = createWorkerLeaseReconciler({
			store: storeWith([]),
			docker: {
				list: vi.fn(async () => [
					{
						name: "hobo-00000000-0000-4000-8000-000000000099",
						containerId: "cid",
						state: "running" as const,
					},
				]),
				stop,
				remove,
			},
			workerAccountId: "worker-a",
			workerMemoryMb: 6_144,
			now: () => NOW,
		});
		await reconciler.reconcile();
		expect(stop).not.toHaveBeenCalled();
		expect(remove).not.toHaveBeenCalled();
	});

	it("does not stop a running container while custody reports in-flight work", async () => {
		const stop = vi.fn(async () => undefined);
		const remove = vi.fn(async () => undefined);
		const clock = NOW - 3 * 60_000;
		const reconciler = createWorkerLeaseReconciler({
			store: storeWith([]),
			docker: {
				list: vi.fn(async () => [
					{
						name: "hobo-00000000-0000-4000-8000-000000000099",
						containerId: "cid",
						state: "running" as const,
						createdAtMs: clock,
					},
				]),
				stop,
				remove,
			},
			workerAccountId: "worker-a",
			workerMemoryMb: 6_144,
			now: () => NOW,
			containerCustody: async () => true,
		});
		await reconciler.reconcile();
		expect(stop).not.toHaveBeenCalled();
		expect(remove).not.toHaveBeenCalled();
	});

	it("protects the labeled container of an active lease during reconciliation", async () => {
		const lease = staleLease("00000000-0000-4000-8000-000000000099", 1);
		lease.sandboxName = `hobo-${lease.id}`;
		lease.runnerName = `hobo-${lease.id}`;
		lease.state = "running";
		const stop = vi.fn(async () => undefined);
		const remove = vi.fn(async () => undefined);
		const reconciler = createWorkerLeaseReconciler({
			store: storeWith([lease]),
			docker: {
				list: vi.fn(async () => [
					{
						name: `hobo-${lease.id}`,
						containerId: "active",
						state: "running" as const,
						createdAtMs: NOW - 3 * 60_000,
					},
				]),
				stop,
				remove,
			},
			workerAccountId: "worker-a",
			workerMemoryMb: 6_144,
			now: () => NOW,
			containerCustody: async ({ container }) =>
				container.name === `hobo-${lease.id}`,
		});
		await reconciler.reconcile();
		expect(stop).not.toHaveBeenCalled();
		expect(remove).not.toHaveBeenCalled();
	});

	it("stops unleased running containers after the orphan grace", async () => {
		const stop = vi.fn(async () => undefined);
		const remove = vi.fn(async () => undefined);
		const clock = NOW - 3 * 60_000;
		const reconciler = createWorkerLeaseReconciler({
			store: storeWith([]),
			docker: {
				list: vi.fn(async () => [
					{
						name: "hobo-00000000-0000-4000-8000-000000000099",
						containerId: "cid",
						state: "running" as const,
						createdAtMs: clock,
					},
				]),
				stop,
				remove,
			},
			workerAccountId: "worker-a",
			workerMemoryMb: 6_144,
			now: () => NOW,
		});
		await reconciler.reconcile();
		expect(stop).toHaveBeenCalled();
		expect(remove).toHaveBeenCalled();
	});

	it("does not stop unleased running containers while draining", async () => {
		const stop = vi.fn(async () => undefined);
		const remove = vi.fn(async () => undefined);
		const reconciler = createWorkerLeaseReconciler({
			store: storeWith([]),
			docker: {
				list: vi.fn(async () => [
					{
						name: "hobo-orphan",
						containerId: "cid",
						state: "running" as const,
					},
				]),
				stop,
				remove,
			},
			workerAccountId: "worker-a",
			workerMemoryMb: 6_144,
			now: () => NOW,
		});
		await reconciler.reconcile({ draining: true });
		expect(stop).not.toHaveBeenCalled();
		expect(remove).not.toHaveBeenCalled();
	});

	it("recovers a restarted SQLite journal full of stale leases on the first reconciliation", async () => {
		const root = mkdtempSync(join(tmpdir(), "hobo-ci-lease-restart-"));
		const path = join(root, "worker.sqlite");
		let store = new SqliteCiStore(path, { providers: githubCiProviders });
		let open = true;
		try {
			await store.configure(
				configuration,
				0,
				new Date(NOW - 3_600_000).toISOString(),
			);
			const account = configuration.accounts[0];
			if (!account) throw new Error("fixture account");
			for (const jobId of [1, 2]) {
				const job = create(JobSchema, {
					id: jobId,
					runId: 900,
					runAttempt: 1,
					repositoryId: 101,
					installationId: 10,
					repository: "Org/Repo",
					labels: ["hobo"],
					action: "queued",
					isolatedRequired: true,
					memoryClass: "heavy",
					memoryMb: 6_144,
				});
				const at = new Date(NOW - 3_600_000).toISOString();
				await store.queue(job, at, 1);
				const reserved = await store.reserve(account, job, at, 1);
				if (!reserved) throw new Error("fixture reservation");
				await store.transition(
					reserved.id,
					["reserved"],
					(lease) => {
						lease.state = "dispatching";
					},
					"ci.DispatchRequested",
					at,
					1,
				);
			}
			expect(await store.activeLeases()).toHaveLength(2);
			store.close();
			open = false;
			store = new SqliteCiStore(path, { providers: githubCiProviders });
			open = true;
			const reconciler = createWorkerLeaseReconciler({
				store,
				docker: {
					list: vi.fn(async () => []),
					stop: vi.fn(async () => undefined),
					remove: vi.fn(async () => undefined),
				},
				workerAccountId: "worker-a",
				workerMemoryMb: 6_144,
				orphanGraceMs: 1_000,
				now: () => NOW,
			});

			const result = await reconciler.reconcile();

			expect(result.inventoryKnown).toBe(true);
			expect(result.liveLeaseIds.size).toBe(0);
			expect(await store.activeLeases()).toEqual([]);
			expect(
				(await store.pendingJobs()).map((job) => job.id).sort((a, b) => a - b),
			).toEqual([1, 2]);
		} finally {
			if (open) store.close();
			rmSync(root, { recursive: true, force: true });
		}
	});
});
