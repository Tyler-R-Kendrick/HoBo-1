import { randomUUID } from "node:crypto";
import type {
	CiEventPage,
	EventCursor,
	LeaseEventsQuery,
	SequencedCiEvent,
} from "@hobo/ci-core";
import type { SqliteCiStore } from "@hobo/ci-core/sqlite";
import { expect, it, vi } from "vitest";
import type { HostedInboxStore } from "../src/hosted-runtime.js";
import {
	createIsolatedContainerController,
	type IsolatedWorkerStore,
} from "../src/isolated-worker/container-controller.js";
import type { DockerDriver } from "../src/isolated-worker/docker-driver.js";
import { configuration, job, LATER, NOW } from "./relay-cache-fixtures.js";
export type WorkerContractStore = HostedInboxStore &
	IsolatedWorkerStore &
	Pick<SqliteCiStore, "assignedJob" | "withdrawQueuedJob"> & {
		eventsSince(cursor: EventCursor): Promise<CiEventPage>;
		leaseEvents(query: LeaseEventsQuery): Promise<SequencedCiEvent[]>;
	};
export function workerStoreContract(
	fixture: () => {
		store: WorkerContractStore;
		revision: number;
		journalHead?: () => Promise<number>;
	},
) {
	it("fences and retires an interrupted isolated create", async () => {
		const { store, revision } = fixture();
		const account = configuration().accounts[0];
		if (!account) throw new Error("missing account");
		const demand = job(1);
		await store.queue(demand, NOW, revision);
		const lease = await store.reserve(account, demand, NOW, revision);
		if (!lease) throw new Error("missing isolated lease");
		await store.transition(
			lease.id,
			["reserved"],
			(entry) => {
				entry.state = "dispatching";
				entry.sandboxName = `hobo-${entry.id}`;
				entry.sandboxStage = "creating";
			},
			"ci.DispatchRequested",
			NOW,
		);
		const docker: DockerDriver = {
			create: vi.fn(),
			start: vi.fn(),
			exec: vi.fn(),
			stop: vi.fn(async () => undefined),
			remove: vi.fn(async () => undefined),
			isRunning: vi.fn(async () => true),
			list: vi.fn(async () => [
				{
					name: `hobo-${lease.id}`,
					containerId: "session",
					state: "running" as const,
				},
			]),
		};
		const controller = createIsolatedContainerController({
			store,
			docker,
			workerAccountId: "box",
			workerImage: "hobo-ci-worker:local",
			publicOrigin: "https://relay.example",
			now: () => LATER,
			github: {
				request: async () =>
					Response.json({
						id: 1,
						run_id: 900,
						status: "completed",
						labels: ["hobo"],
					}),
			},
		});
		await controller.reconcileLeases();
		expect(docker.stop).toHaveBeenCalledWith(`hobo-${lease.id}`, "session");
		expect(docker.remove).toHaveBeenCalledOnce();
		expect(await store.get(lease.id)).toMatchObject({
			state: "completed",
			sandboxStage: "stopped",
			usageCompletedAt: LATER,
		});
		expect(
			await store.transition(
				lease.id,
				["dispatching"],
				(entry) => {
					entry.state = "dispatched";
				},
				"ci.SandboxCreated",
				LATER,
			),
		).toBeUndefined();
	});

	it("fails closed for unbound repositories", async () => {
		const { store } = fixture();
		const account = configuration().accounts[0];
		if (!account) throw new Error("fixture account");
		const foreign = job(1);
		foreign.repositoryId = 999;
		await expect(store.reserve(account, foreign, NOW)).rejects.toThrow(
			/connection revoked/,
		);
	});

	it("fences transitions by state and exposes the latest intent", async () => {
		const { store, revision } = fixture();
		const account = configuration().accounts[0];
		if (!account) throw new Error("fixture account");
		const lease = await store.reserve(account, job(1), NOW, revision);
		if (!lease) throw new Error("reservation");
		const moved = await store.transition(
			lease.id,
			["reserved"],
			(entry) => {
				entry.sandboxName = `hobo-${lease.id}`;
				entry.state = "dispatching";
			},
			"ci.DispatchRequested",
			NOW,
			revision,
		);
		expect(moved?.state).toBe("dispatching");
		expect(
			await store.transition(
				lease.id,
				["reserved"],
				() => undefined,
				"ci.DispatchRequested",
				NOW,
			),
		).toBe(undefined);
		const intents = await store.latestLeaseIntents([lease.id, randomUUID()]);
		expect(
			intents.map((event) => [event.leaseId, event.type, event.at]),
		).toEqual([[lease.id, "ci.DispatchRequested", NOW]]);
		expect(await store.latestLeaseIntents([])).toEqual([]);
	});

	it("reads an account's events after a cursor, in log order", async () => {
		const { store, revision, journalHead } = fixture();
		const account = configuration().accounts[0];
		if (!account) throw new Error("fixture account");
		await store.queue(job(1), NOW, revision);
		const lease = await store.reserve(account, job(1), NOW, revision);
		if (!lease) throw new Error("reservation");
		const newest = await store.eventsSince({
			accountId: "hobo-labs",
			limit: 10,
		});

		expect(newest.events.map((entry) => entry.event?.type)).toEqual([
			"ci.JobQueued",
			"ci.LeaseReserved",
		]);
		const positions = newest.events.map((entry) => entry.seq);
		expect(positions).toEqual([...positions].sort((a, b) => a - b));
		expect(new Set(positions).size).toBe(positions.length);
		expect(newest.cursor).toBe(positions.at(-1));
		if (journalHead) expect(await journalHead()).toBe(newest.cursor);
		const idle = await store.eventsSince({
			accountId: "hobo-labs",
			after: newest.cursor,
			limit: 10,
		});
		expect(idle.events).toEqual([]);
		expect(idle.cursor).toBe(newest.cursor);
		await store.transition(
			lease.id,
			["reserved"],
			(entry) => {
				entry.state = "dispatching";
			},
			"ci.DispatchRequested",
			LATER,
			revision,
		);
		const next = await store.eventsSince({
			accountId: "hobo-labs",
			after: newest.cursor,
			limit: 10,
		});
		expect(
			next.events.map((entry) => [entry.event?.type, entry.event?.leaseId]),
		).toEqual([["ci.DispatchRequested", lease.id]]);
		expect(next.cursor).toBeGreaterThan(newest.cursor);

		const walked: string[] = [];
		let after = 0;
		for (;;) {
			const page = await store.eventsSince({
				accountId: "hobo-labs",
				after,
				limit: 1,
			});
			if (page.events.length === 0) break;
			expect(page.events.length).toBe(1);
			walked.push(page.events[0]?.event?.type ?? "");
			after = page.cursor;
		}
		expect(walked).toEqual([
			"ci.JobQueued",
			"ci.LeaseReserved",
			"ci.DispatchRequested",
		]);
		expect(
			(
				await store.eventsSince({ accountId: "hobo-labs", limit: 2 })
			).events.map((entry) => entry.event?.type),
		).toEqual(["ci.LeaseReserved", "ci.DispatchRequested"]);
		await expect(
			store.eventsSince({ accountId: "", limit: 10 }),
		).rejects.toThrow(/account/);
		await expect(
			store.eventsSince({ accountId: "hobo-labs", limit: 0 }),
		).rejects.toThrow(/limit/);
	});

	it("reads a lease's events by its id, for its own account only", async () => {
		const { store, revision } = fixture();
		const account = configuration().accounts[0];
		if (!account) throw new Error("fixture account");
		const first = await store.reserve(account, job(1), NOW, revision);
		const second = await store.reserve(account, job(2), NOW, revision);
		if (!first || !second) throw new Error("reservation");
		await store.transition(
			first.id,
			["reserved"],
			(entry) => {
				entry.state = "dispatching";
			},
			"ci.DispatchRequested",
			LATER,
			revision,
		);
		const events = await store.leaseEvents({
			accountId: "hobo-labs",
			leaseId: first.id,
			limit: 20,
		});
		expect(events.map((entry) => entry.event?.type)).toEqual([
			"ci.LeaseReserved",
			"ci.DispatchRequested",
		]);
		expect(events.every((entry) => entry.event?.leaseId === first.id)).toBe(
			true,
		);

		expect(
			(
				await store.leaseEvents({
					accountId: "hobo-labs",
					leaseId: first.id,
					limit: 1,
				})
			).map((entry) => entry.event?.type),
		).toEqual(["ci.DispatchRequested"]);

		expect(
			await store.leaseEvents({
				accountId: "other-co",
				leaseId: first.id,
				limit: 20,
			}),
		).toEqual([]);
		await expect(
			store.leaseEvents({ accountId: "hobo-labs", leaseId: "", limit: 20 }),
		).rejects.toThrow(/lease/);
	});

	it("binds the runner's job and fences it from re-reservation", async () => {
		const { store, revision } = fixture();
		const account = configuration().accounts[0];
		if (!account) throw new Error("fixture account");
		const lease = await store.reserve(account, job(1), NOW, revision);
		if (!lease) throw new Error("reservation");
		const running = job(1, "in_progress");
		running.runnerName = lease.runnerName;
		await store.observe(running, NOW, revision);
		expect((await store.get(lease.id))?.actualJobId).toBe(1);
		expect((await store.assignedJob(job(1)))?.leaseId).toBe(lease.id);
		const completed = job(1, "completed");
		completed.runnerName = lease.runnerName;
		await store.observe(completed, LATER, revision);
		expect(await store.assignedJob(job(1))).toBe(undefined);
		await store.queue(job(1), LATER, revision);
		expect(await store.pendingJobs()).toEqual([]);
	});

	it("keeps an assigned host when GitHub gives its original demand to a different runner", async () => {
		const { store, revision } = fixture();
		const owner = configuration().accounts[0];
		if (!owner) throw new Error("fixture account");
		const a = await store.reserve(owner, job(1), NOW, revision);
		const b = await store.reserve(owner, job(2), NOW, revision);
		if (!a || !b) throw new Error("missing funded hosts");
		await store.observe(
			{ ...job(3), action: "in_progress", runnerName: b.runnerName },
			NOW,
			revision,
		);
		await store.observe(
			{ ...job(2), action: "in_progress", runnerName: a.runnerName },
			NOW,
			revision,
		);
		expect(await store.withdrawQueuedJob?.(job(2), LATER, revision, a.id)).toBe(
			false,
		);
		expect(await store.get(b.id)).toMatchObject({
			state: "reserved",
			actualJobId: 3,
		});
	});

	it("withdraws isolated demand without re-queueing when a foreign runner wins", async () => {
		const { store, revision } = fixture();
		const account = configuration().accounts[0];
		if (!account) throw new Error("fixture account");
		await store.queue(job(1), NOW, revision);
		const lease = await store.reserve(account, job(1), NOW, revision);
		if (!lease) throw new Error("reservation");
		await store.transition(
			lease.id,
			["reserved"],
			(entry) => {
				entry.state = "dispatching";
			},
			"ci.DispatchRequested",
			NOW,
			revision,
		);
		expect(await store.withdrawQueuedJob(job(1), NOW, revision)).toBe(true);
		expect((await store.get(lease.id))?.state).toBe("cancelled");
		expect(await store.pendingJobs()).toEqual([]);
		expect(await store.activeLeases()).toEqual([]);
	});
}
