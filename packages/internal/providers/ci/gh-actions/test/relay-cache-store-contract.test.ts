import { create } from "@bufbuild/protobuf";
import { ConnectionSchema, eventJob } from "@hobo/ci-core";
import { beforeEach, describe, expect, it } from "vitest";
import type { HostedControlStore } from "../src/hosted-control.js";
import type { HostedInboxStore } from "../src/hosted-runtime.js";
import type { IsolatedWorkerStore } from "../src/isolated-worker/container-controller.js";
import {
	RelayCacheStore,
	RelayConfigReadOnlyError,
	relayLeaseId,
} from "../src/relay-cache/index.js";
import type { RelayMcpStore } from "../src/relay-mcp-server.js";
import {
	configuration,
	delivery,
	foreignJob,
	job,
	LATER,
	NOW,
	openRelayCache,
	type RelayCacheHarness,
	twoAccounts,
} from "./relay-cache-fixtures.js";

/**
 * Compile-time conformance: the cache store is every store port the hosted
 * relay composes today (ci-vercel's SandboxLeaseStore and ProxyQuotaStore are
 * the same method shapes; that package cannot be imported from here).
 */
type HostedRelayPorts = HostedInboxStore &
	HostedControlStore &
	IsolatedWorkerStore &
	RelayMcpStore;
const conforms = (store: RelayCacheStore): HostedRelayPorts => store;

import { workerStoreContract } from "./worker-store-contract.js";

describe("relay cache store: CI store contract", () => {
	let harness: RelayCacheHarness;

	it("implements the hosted relay's store ports", () => {
		expect(conforms(openRelayCache().store)).toBeInstanceOf(RelayCacheStore);
	});
	let revision = 1;
	const account = () => {
		const found = configuration().accounts[0];
		if (!found) throw new Error("fixture account");
		return found;
	};
	beforeEach(() => {
		harness = openRelayCache();
		revision = harness.config.revision();
	});

	it.each([1, 2])(
		"keeps the hold after GitHub assigns job %i",
		async (assignedId) => {
			const { store } = harness;
			const demand = { ...job(1), queueDeadlineAt: LATER };
			await store.queue(demand, NOW, revision);
			const lease = await store.reserve(account(), demand, NOW, revision);
			if (!lease) throw new Error("missing funded host");
			const running = {
				...job(assignedId),
				action: "in_progress",
				runnerName: lease.runnerName,
				queueDeadlineAt: LATER,
			};
			await store.observe(running, NOW, revision);
			await store.queue(demand, NOW, revision);
			expect((await store.pendingJobs()).map((job) => job.id)).toEqual(
				assignedId === demand.id ? [] : [demand.id],
			);
			expect(await store.expireQueued(demand, LATER, revision)).toBe(
				assignedId !== demand.id,
			);
			expect(await store.pendingJobs()).toEqual([]);
			expect(await store.expireQueued(running, LATER, revision)).toBe(false);
			await store.cancelAndRequeue(lease.id, demand, LATER);
			expect((await store.get(lease.id))?.state).toBe("reserved");
			expect((await store.assignedJob(running))?.leaseId).toBe(lease.id);
		},
	);

	it("serves read-only configuration and refuses configuration writes", async () => {
		const { store } = harness;
		expect((await store.configuration())?.revision).toBe(1);
		expect(await store.ready()).toBe(true);
		const snapshot = await store.policySnapshot();
		expect(snapshot.state?.revision).toBe(1);
		expect(snapshot.policies).toEqual([]);
		await expect(store.configure()).rejects.toBeInstanceOf(
			RelayConfigReadOnlyError,
		);
		await expect(store.putControlRecordMonotonic()).rejects.toThrow(
			/read-only/,
		);
		await expect(store.queue(job(2), NOW, revision + 1)).rejects.toThrow(
			/configuration revision conflict/,
		);
	});

	it("serves a policy record from configuration", async () => {
		harness.config.set(configuration(), [
			{ accountId: "hobo-labs", bodyJson: '{"maxRuntimeMinutes":30}' },
		]);
		expect(
			(await harness.store.controlRecord("ci-policy:hobo-labs"))?.bodyJson,
		).toBe('{"maxRuntimeMinutes":30}');
		expect(await harness.store.controlRecord("contract:note")).toBeUndefined();
	});

	workerStoreContract(() => ({ store: harness.store, revision }));
	it("dedupes queued demand", async () => {
		const { store } = harness;
		await store.queue(job(1), NOW, revision);
		await store.queue(job(1), NOW, revision);
		expect((await store.pendingJobs()).map((entry) => entry.id)).toEqual([1]);
	});

	it("reserves isolated demand on the zero-price box offer", async () => {
		const { store } = harness;
		await store.queue(job(1), NOW, revision);
		const lease = await store.reserve(account(), job(1), NOW, revision);
		expect(lease).toMatchObject({
			id: relayLeaseId({ repositoryId: 101, jobId: 1, runAttempt: 1 }),
			provider: "hobo-box-worker",
			offerId: "box-isolated",
			state: "reserved",
			jobId: 1,
			reservedPaidMicros: 0,
			runnerName: `hobo-${lease?.id}`,
		});
		expect(await store.pendingJobs()).toEqual([]);
		expect((await store.reserve(account(), job(1), NOW, revision))?.id).toBe(
			lease?.id,
		);
		expect((await store.activeLeases()).map((entry) => entry.id)).toEqual([
			lease?.id,
		]);
		expect((await store.accountLeases("hobo-labs")).length).toBe(1);
		expect((await store.get(lease?.id ?? ""))?.state).toBe("reserved");
		// Offer concurrency is two: a third job waits for capacity.
		await store.reserve(account(), job(2), NOW, revision);
		expect(await store.reserve(account(), job(3), NOW, revision)).toBe(
			undefined,
		);
	});

	it("keeps a job change with the account that owned the repository when it was written", async () => {
		const { store } = harness;
		await store.queue(job(1), NOW, revision);
		const moved = twoAccounts();
		const [, theirs] = moved.connections;
		if (!theirs) throw new Error("fixture connection");
		moved.connections = [
			create(ConnectionSchema, {
				...theirs,
				repository: "Org/Repo",
				repositoryId: 101,
				installationId: 10,
			}),
		];
		revision = harness.config.set(moved);
		await store.observe(job(1, "completed"), LATER, revision);
		await store.queue(job(2), LATER, revision);
		const jobs = async (accountId: string) =>
			(await store.eventsSince({ accountId, after: 0, limit: 50 })).events.map(
				(entry) => [
					entry.event?.type,
					entry.event ? eventJob(entry.event)?.id : undefined,
				],
			);
		expect(await jobs("hobo-labs")).toEqual([["ci.JobQueued", 1]]);
		expect(await jobs("other-co")).toEqual([
			["ci.JobCompleted", 1],
			["ci.JobQueued", 2],
		]);
	});

	it("never reads another account's changes", async () => {
		harness = openRelayCache(twoAccounts());
		const { store } = harness;
		const [mine, theirs] = twoAccounts().accounts;
		if (!mine || !theirs) throw new Error("fixture accounts");
		await store.queue(job(1), NOW, revision);
		await store.queue(foreignJob(2), NOW, revision);
		const lease = await store.reserve(mine, job(1), NOW, revision);
		const foreign = await store.reserve(theirs, foreignJob(2), NOW, revision);
		if (!lease || !foreign) throw new Error("reservation");
		for (const [accountId, leaseId, jobId] of [
			["hobo-labs", lease.id, 1],
			["other-co", foreign.id, 2],
		] as const) {
			const page = await store.eventsSince({ accountId, after: 0, limit: 50 });
			expect(
				page.events.map((entry) => [
					entry.event?.type,
					entry.event?.leaseId ?? "",
				]),
			).toEqual([
				["ci.JobQueued", ""],
				["ci.LeaseReserved", leaseId],
			]);
			expect(page.events[0]?.event?.detail).toContain(`"id":${jobId}`);
			expect(
				(await store.eventsSince({ accountId, limit: 50 })).events,
			).toEqual(page.events);
		}
		expect(
			(await store.eventsSince({ accountId: "nobody", after: 0, limit: 50 }))
				.events,
		).toEqual([]);
	});

	it("pages an account's changes exactly, whatever another account does", async () => {
		harness = openRelayCache(twoAccounts());
		const { store } = harness;
		const [mine, theirs] = twoAccounts().accounts;
		if (!mine || !theirs) throw new Error("fixture accounts");
		await store.queue(job(1), NOW, revision);
		for (let index = 0; index < 25; index += 1)
			await store.queue(foreignJob(100 + index), NOW);
		await store.queue(job(2), NOW, revision);
		const all = await store.eventsSince({
			accountId: "hobo-labs",
			after: 0,
			limit: 10,
		});
		expect(all.events.map((entry) => entry.event?.accountId)).toEqual([
			"hobo-labs",
			"hobo-labs",
		]);
		expect(all.more).toBe(false);
		expect(all.truncated).toBe(false);
		const [first, second] = all.events.map((entry) => entry.seq);
		expect(all.cursor).toBe(second);
		const page = await store.eventsSince({
			accountId: "hobo-labs",
			after: 0,
			limit: 1,
		});
		expect(page.events.map((entry) => entry.seq)).toEqual([first]);
		expect(page.more).toBe(true);
		const rest = await store.eventsSince({
			accountId: "hobo-labs",
			after: page.cursor,
			limit: 1,
		});
		expect(rest.events.map((entry) => entry.seq)).toEqual([second]);
		expect(rest.more).toBe(false);
		const one = await store.eventsSince({ accountId: "hobo-labs", limit: 1 });
		expect(one.events.map((entry) => entry.seq)).toEqual([second]);
		expect(one.truncated).toBe(true);
		await store.queue(foreignJob(200), LATER);
		const idle = await store.eventsSince({
			accountId: "hobo-labs",
			after: all.cursor,
			limit: 10,
		});
		expect(idle.events).toEqual([]);
		expect(idle.cursor).toBe(all.cursor);
		void theirs;
	});

	it("requeues aborted isolated leases under the next generation and settles box leases", async () => {
		const { store } = harness;
		const first = await store.reserve(account(), job(1), NOW, revision);
		if (!first) throw new Error("reservation");
		await store.abortIsolatedAndRequeue(first.id, job(1), NOW);
		expect((await store.get(first.id))?.state).toBe("cancelled");
		expect((await store.pendingJobs()).map((entry) => entry.id)).toEqual([1]);
		const second = await store.reserve(account(), job(1), NOW, revision);
		if (!second) throw new Error("re-reservation");
		expect(second.id).toBe(
			relayLeaseId({ repositoryId: 101, jobId: 1, runAttempt: 1 }, 1),
		);
		expect(second.budgetAdmissionAttempt).toBe(2);
		expect(
			await store.settleObserved(second.id, 0, 1, LATER, undefined, LATER, {
				state: "running",
				hostRunId: 0,
				runnerId: 0,
			}),
		).toBe(undefined);
		for (const [reported, completed] of [
			[LATER, "invalid"],
			["invalid", NOW],
			[NOW, LATER],
			[NOW, "2026-01-01T00:00:00Z"],
		] as const) {
			await expect(
				store.settle(second.id, 0, 1, reported, undefined, completed),
			).rejects.toThrow("invalid settlement time");
		}
		expect((await store.get(second.id))?.state).toBe("reserved");
		const settled = await store.settle(second.id, 0, 3, LATER, job(1));
		expect(settled).toMatchObject({ state: "completed", billedMinutes: 3 });
		expect((await store.pendingJobs()).map((entry) => entry.id)).toEqual([1]);
		expect(await store.settle(second.id, 0, 3, LATER)).toBe(undefined);
		const third = await store.reserve(account(), job(1), LATER, revision);
		expect(third?.id).toBe(
			relayLeaseId({ repositoryId: 101, jobId: 1, runAttempt: 1 }, 2),
		);
	});

	it("dedupes and replay-guards webhook deliveries and hands new ones to intake", async () => {
		const { store, intake } = harness;
		const body = '{"action":"queued","n":1}';
		expect(await store.acceptWebhook(delivery("d-1", body))).toEqual({
			duplicate: false,
		});
		expect(await store.hasWebhook("d-1")).toBe(true);
		expect(await store.hasWebhook("d_bad")).toBe(false);
		expect(await store.acceptWebhook(delivery("d-1", body))).toEqual({
			duplicate: true,
		});
		await expect(
			store.acceptWebhook(delivery("d-1", '{"other":true}')),
		).rejects.toThrow(/conflicting webhook delivery id/);
		expect(await store.acceptWebhook(delivery("d-2", body))).toEqual({
			duplicate: true,
		});
		await expect(store.acceptWebhook(delivery("bad_id", body))).rejects.toThrow(
			/invalid webhook envelope/,
		);
		await store.acceptIgnoredWebhook(delivery("d-ignored", '{"x":1}'));
		expect(intake.map((entry) => entry.deliveryId)).toEqual(["d-1"]);
		expect(Buffer.from(intake[0]?.rawBody ?? []).toString()).toBe(body);
		// No inbox: there is nothing to claim; the queue pushes deliveries.
		expect(await store.claimWebhook()).toBe(undefined);
	});

	it("lets GitHub redeliver a delivery intake refused", async () => {
		const failing = openRelayCache(configuration(), {
			intake: {
				enqueue: async () => {
					throw new Error("queue unavailable");
				},
			},
		});
		await expect(
			failing.store.acceptWebhook(delivery("d-9", '{"action":"queued"}')),
		).rejects.toThrow(/queue unavailable/);
		expect(await failing.store.hasWebhook("d-9")).toBe(false);
	});
});
