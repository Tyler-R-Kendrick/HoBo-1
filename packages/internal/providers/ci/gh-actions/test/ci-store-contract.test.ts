import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { create, equals } from "@bufbuild/protobuf";
import {
	type Configuration,
	eventJob,
	LeaseSchema,
	SandboxAllowanceSchema,
	SandboxPricingSchema,
} from "@hobo/ci-core";
import { SqliteCiStore } from "@hobo/ci-core/sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { githubCiProviders } from "../src/provider-contracts.js";
import {
	configuration,
	delivery,
	foreignJob,
	job,
	LATER,
	NOW,
	openRelayCache,
	twoAccounts,
} from "./relay-cache-fixtures.js";
import {
	type WorkerContractStore,
	workerStoreContract,
} from "./worker-store-contract.js";

type ContractStore = WorkerContractStore & {
	configure(
		config: Configuration,
		revision: number,
		at: string,
	): Promise<{ revision: number }>;
	putControlRecord(
		key: string,
		accountId: string,
		bodyJson: string,
		at: string,
	): Promise<void>;
	putControlRecordMonotonic(
		key: string,
		accountId: string,
		bodyJson: string,
		at: string,
		terminalStatus: string,
	): Promise<{ bodyJson: string } | undefined>;
	controlRecord(key: string): Promise<{ bodyJson: string } | undefined>;
	hasWebhook(deliveryId: string): Promise<boolean>;
	journalHead(): Promise<number>;
};

function storeContract(
	name: string,
	open: () => Promise<{ store: ContractStore; close: () => Promise<void> }>,
) {
	describe(`${name} CI store contract`, () => {
		let store: ContractStore;
		let close: () => Promise<void> = async () => undefined;
		let revision = 0;
		beforeEach(async () => {
			await close();
			({ store, close } = await open());
			revision = (await store.configure(configuration(), 0, NOW)).revision;
		});
		afterAll(async () => {
			await close();
		});

		it("compare-and-swaps configuration revisions", async () => {
			expect(revision).toBe(1);
			expect((await store.configuration())?.revision).toBe(1);
			await expect(store.configure(configuration(), 0, NOW)).rejects.toThrow(
				/configuration revision conflict/,
			);
			expect(await store.ready()).toBe(true);
			const snapshot = await store.policySnapshot();
			expect(snapshot.state?.revision).toBe(1);
			expect(snapshot.policies).toEqual([]);
		});

		workerStoreContract(() => ({
			store,
			revision,
			journalHead: () => store.journalHead(),
		}));
		it("round-trips control records", async () => {
			await store.putControlRecord(
				"contract:note",
				"hobo-labs",
				'{"a":1}',
				NOW,
			);
			expect((await store.controlRecord("contract:note"))?.bodyJson).toBe(
				'{"a":1}',
			);
			await expect(
				store.putControlRecord("contract:note", "other", '{"a":2}', NOW),
			).rejects.toThrow(/another account/);
		});

		it("keeps a control record's terminal status against a late earlier writer", async () => {
			const put = (status: string, step: number) =>
				store.putControlRecordMonotonic(
					"contract:operation",
					"hobo-labs",
					JSON.stringify({ status, step }),
					NOW,
					"ready",
				);
			expect((await put("planned", 1))?.bodyJson).toBe(
				'{"status":"planned","step":1}',
			);
			expect((await put("applied", 2))?.bodyJson).toBe(
				'{"status":"applied","step":2}',
			);
			expect((await put("ready", 3))?.bodyJson).toBe(
				'{"status":"ready","step":3}',
			);
			// A slower request that still carries the earlier status loses.
			expect((await put("applied", 4))?.bodyJson).toBe(
				'{"status":"ready","step":3}',
			);
			expect((await store.controlRecord("contract:operation"))?.bodyJson).toBe(
				'{"status":"ready","step":3}',
			);
			expect((await put("ready", 5))?.bodyJson).toBe(
				'{"status":"ready","step":5}',
			);
			await expect(
				store.putControlRecordMonotonic(
					"contract:operation",
					"other",
					'{"status":"ready"}',
					NOW,
					"ready",
				),
			).rejects.toThrow(/another account/);
		});
		it("dedupes queued demand", async () => {
			await store.queue(job(1), NOW, revision);
			await store.queue(job(1), NOW, revision);
			expect((await store.pendingJobs()).map((entry) => entry.id)).toEqual([1]);
			await expect(store.queue(job(2), NOW, revision + 1)).rejects.toThrow(
				/configuration revision conflict/,
			);
		});

		it("reserves isolated demand on the zero-price box offer", async () => {
			const account = configuration().accounts[0];
			if (!account) throw new Error("fixture account");
			await store.queue(job(1), NOW, revision);
			const lease = await store.reserve(account, job(1), NOW, revision);
			expect(lease).toMatchObject({
				provider: "hobo-box-worker",
				offerId: "box-isolated",
				state: "reserved",
				jobId: 1,
				reservedPaidMicros: 0,
				runnerName: `hobo-${lease?.id}`,
			});
			expect(await store.pendingJobs()).toEqual([]);
			expect((await store.reserve(account, job(1), NOW, revision))?.id).toBe(
				lease?.id,
			);
			expect((await store.activeLeases()).map((entry) => entry.id)).toEqual([
				lease?.id,
			]);
			expect((await store.accountLeases("hobo-labs")).length).toBe(1);
			expect((await store.get(lease?.id ?? ""))?.state).toBe("reserved");
			// Offer concurrency is two: a third job waits for capacity.
			await store.reserve(account, job(2), NOW, revision);
			expect(await store.reserve(account, job(3), NOW, revision)).toBe(
				undefined,
			);
		});

		it("keeps a job event with the account that owned the repository when it was written", async () => {
			await store.queue(job(1), NOW, revision);
			// The repository's connection moves to another account.
			const moved = twoAccounts();
			const [, theirs] = moved.connections;
			if (!theirs) throw new Error("fixture connection");
			theirs.repository = "Org/Repo";
			theirs.repositoryId = 101;
			theirs.installationId = 10;
			moved.connections.splice(0, 1);
			revision = (await store.configure(moved, revision, LATER)).revision;
			const completed = job(1, "completed");
			await store.observe(completed, LATER, revision);
			await store.queue(job(2), LATER, revision);
			const jobs = async (accountId: string) =>
				(
					await store.eventsSince({ accountId, after: 0, limit: 50 })
				).events.map((entry) => [
					entry.event?.type,
					entry.event ? eventJob(entry.event)?.id : undefined,
				]);
			// What was journalled under the first owner stays the first owner's;
			// the new owner reads only what happened after the move.
			expect(await jobs("hobo-labs")).toEqual([["ci.JobQueued", 1]]);
			expect(await jobs("other-co")).toEqual([
				["ci.JobCompleted", 1],
				["ci.JobQueued", 2],
			]);
		});

		it("never reads another account's events", async () => {
			const config = twoAccounts();
			revision = (await store.configure(config, revision, NOW)).revision;
			const [mine, theirs] = config.accounts;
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
				const page = await store.eventsSince({
					accountId,
					after: 0,
					limit: 50,
				});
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
			// A configuration change belongs to the partition, not to an account.
			const stranger = await store.eventsSince({
				accountId: "nobody",
				after: 0,
				limit: 50,
			});
			expect(stranger.events).toEqual([]);
		});

		it("reads exactly an account's events, whatever another account journals", async () => {
			// Two of the account's events with a neighbour's between and after
			// them, and the partition's own (configuration) before them all.
			await store.putControlRecord("mine-1", "hobo-labs", "{}", NOW);
			for (let index = 0; index < 25; index += 1)
				await store.putControlRecord(`theirs-${index}`, "other-co", "{}", NOW);
			await store.putControlRecord("mine-2", "hobo-labs", "{}", NOW);
			await store.putControlRecord("theirs-last", "other-co", "{}", NOW);
			const head = await store.journalHead();

			// Everything of the account's in one read, and no "more": the only
			// bound is the page.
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
			// The cursor is the account's own last event, not the journal's end.
			const [first, second] = all.events.map((entry) => entry.seq);
			expect(all.cursor).toBe(second);
			expect(all.cursor).toBeLessThan(head);

			// A page of one is cut by its size and resumes after its event.
			const page = await store.eventsSince({
				accountId: "hobo-labs",
				after: 0,
				limit: 1,
			});
			expect(page.events.map((entry) => entry.seq)).toEqual([first]);
			expect(page.cursor).toBe(first);
			expect(page.more).toBe(true);
			const rest = await store.eventsSince({
				accountId: "hobo-labs",
				after: page.cursor,
				limit: 1,
			});
			expect(rest.events.map((entry) => entry.seq)).toEqual([second]);
			expect(rest.more).toBe(false);

			// The newest read holds both; asked for one, it says an older one
			// is left, and hands back the same cursor either way.
			const newest = await store.eventsSince({
				accountId: "hobo-labs",
				limit: 10,
			});
			expect(newest.events).toEqual(all.events);
			expect(newest.truncated).toBe(false);
			expect(newest.cursor).toBe(second);
			const one = await store.eventsSince({ accountId: "hobo-labs", limit: 1 });
			expect(one.events.map((entry) => entry.seq)).toEqual([second]);
			expect(one.truncated).toBe(true);
			expect(one.cursor).toBe(second);

			// While only the neighbour journals, every read of this account
			// returns nothing new and the cursor it was given.
			await store.putControlRecord("theirs-more", "other-co", "{}", LATER);
			expect(await store.journalHead()).toBeGreaterThan(head);
			const idle = await store.eventsSince({
				accountId: "hobo-labs",
				after: all.cursor,
				limit: 10,
			});
			expect(idle.events).toEqual([]);
			expect(idle.cursor).toBe(all.cursor);
			expect(idle.more).toBe(false);
			expect(
				(await store.eventsSince({ accountId: "hobo-labs", limit: 10 })).cursor,
			).toBe(all.cursor);
			// An account with nothing in the journal reads on from its start.
			const nobody = await store.eventsSince({
				accountId: "nobody",
				limit: 10,
			});
			expect(nobody.events).toEqual([]);
			expect(nobody.cursor).toBe(0);
			expect(nobody.truncated).toBe(false);
		});

		it("requeues aborted isolated leases and settles box leases", async () => {
			const account = configuration().accounts[0];
			if (!account) throw new Error("fixture account");
			const first = await store.reserve(account, job(1), NOW, revision);
			if (!first) throw new Error("reservation");
			await store.cancelAndRequeue(first.id, job(2), NOW);
			await store.abortIsolatedAndRequeue(
				first.id,
				{ ...job(1), runAttempt: 2 },
				NOW,
			);
			expect((await store.get(first.id))?.state).toBe("reserved");
			expect(await store.pendingJobs()).toEqual([]);
			await store.abortIsolatedAndRequeue(first.id, job(1), NOW);
			expect((await store.get(first.id))?.state).toBe("cancelled");
			expect((await store.pendingJobs()).map((entry) => entry.id)).toEqual([1]);
			const second = await store.reserve(account, job(1), NOW, revision);
			if (!second) throw new Error("re-reservation");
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
				).rejects.toThrow(/invalid settlement (?:completion )?time/u);
			}
			expect((await store.get(second.id))?.state).toBe("reserved");
			const settled = await store.settle(second.id, 0, 3, LATER, job(1));
			expect(settled).toMatchObject({ state: "completed", billedMinutes: 3 });
			expect((await store.pendingJobs()).map((entry) => entry.id)).toEqual([1]);
			expect(await store.settle(second.id, 0, 3, LATER)).toBe(undefined);
		});

		it("dedupes, claims, acknowledges and replays-guards webhook deliveries", async () => {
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
			// Same signed bytes under a new id are a replay, not new work.
			expect(await store.acceptWebhook(delivery("d-2", body))).toEqual({
				duplicate: true,
			});
			await expect(
				store.acceptWebhook(delivery("bad_id", body)),
			).rejects.toThrow(/invalid webhook envelope/);
			await store.acceptIgnoredWebhook(delivery("d-ignored", '{"x":1}'));
			const claim = await store.claimWebhook(NOW, 60_000);
			expect(claim).toMatchObject({ deliveryId: "d-1", event: "workflow_job" });
			expect(Buffer.from(claim?.rawBody ?? []).toString()).toBe(body);
			expect(await store.claimWebhook(NOW, 60_000)).toBe(undefined);
			expect(await store.ackWebhook("d-1", "wrong-token")).toBe(false);
			expect(await store.ackWebhook("d-1", claim?.token ?? "")).toBe(true);
			expect(await store.claimWebhook(LATER, 60_000)).toBe(undefined);
		});

		it("backs off failed deliveries and quarantines poison ones", async () => {
			await store.acceptWebhook(delivery("poison", '{"poison":true}'));
			let at = Date.parse(NOW);
			let outcome = "";
			for (let attempt = 1; attempt <= 8; attempt++) {
				const claim = await store.claimWebhook(
					new Date(at).toISOString(),
					1_000,
				);
				expect(claim?.deliveryId).toBe("poison");
				outcome = await store.failWebhook(
					"poison",
					claim?.token ?? "",
					new Date(at).toISOString(),
				);
				if (outcome === "retry")
					expect(
						await store.claimWebhook(new Date(at).toISOString(), 1_000),
					).toBe(undefined);
				at += 301_000;
			}
			expect(outcome).toBe("quarantined");
			expect(await store.claimWebhook(new Date(at).toISOString(), 1_000)).toBe(
				undefined,
			);
			expect(await store.failWebhook("poison", "stale", NOW)).toBe("stale");
		});
	});
}

let sqliteRoot = "";
beforeAll(() => {
	sqliteRoot = mkdtempSync(join(tmpdir(), "hobo-ci-store-contract-"));
});
afterAll(() => {
	rmSync(sqliteRoot, { recursive: true, force: true });
});

storeContract("SqliteCiStore", async () => {
	const store = new SqliteCiStore(join(sqliteRoot, `${randomUUID()}.sqlite`), {
		providers: githubCiProviders,
	});
	return { store, close: async () => store.close() };
});

it.each(["sqlite", "relay-cache"])(
	"%s re-pins only an unsettled lease's own run",
	async (adapter) => {
		const config = configuration();
		const account = config.accounts[0];
		if (!account) throw new Error("missing CI account");
		const sqlite =
			adapter === "sqlite"
				? new SqliteCiStore(":memory:", { providers: githubCiProviders })
				: undefined;
		try {
			const store = sqlite ?? openRelayCache(config).store;
			if (sqlite) await sqlite.configure(config, 0, NOW);
			const lease = await store.reserve(account, job(1), NOW, 1);
			if (!lease) throw new Error("missing runner reservation");
			const repinned = await store.repinRun(lease.id, 900, 901, NOW);
			expect(repinned.originalRunId).toBe(901);
			expect(
				equals(
					LeaseSchema,
					create(LeaseSchema, { ...repinned, originalRunId: 900 }),
					lease,
				),
			).toBe(true);
			expect((await store.get(lease.id))?.originalRunId).toBe(901);
			await expect(store.repinRun(lease.id, 900, 902, NOW)).rejects.toThrow(
				"run re-pin does not match the lease's run",
			);
			await store.settle(lease.id, 0, 1, LATER);
			await expect(store.repinRun(lease.id, 901, 902, LATER)).rejects.toThrow(
				"run re-pin requires an unsettled workflow lease",
			);
			expect((await store.get(lease.id))?.originalRunId).toBe(901);
		} finally {
			sqlite?.close();
		}
	},
);

it.each(["sqlite", "relay-cache"])(
	"%s refuses to clear an assignment using a check made before a newer observation",
	async (adapter) => {
		const config = configuration();
		const account = config.accounts[0];
		if (!account) throw new Error("missing CI account");
		const sqlite =
			adapter === "sqlite"
				? new SqliteCiStore(":memory:", { providers: githubCiProviders })
				: undefined;
		try {
			const store = sqlite ?? openRelayCache(config).store;
			if (sqlite) await sqlite.configure(config, 0, NOW);
			const lease = await store.reserve(account, job(1), NOW, 1);
			if (!lease) throw new Error("missing runner reservation");
			const actual = { ...job(2, "in_progress"), runnerName: lease.runnerName };
			await store.observe(actual, NOW, 1);
			const before = await store.assignedJob(actual);
			if (!before) throw new Error("missing original assignment");
			await store.observe(actual, NOW, 1);
			const current = await store.assignedJob(actual);
			if (!current) throw new Error("missing refreshed assignment");
			await store.settle(lease.id, 12, 1, LATER);
			expect(
				await store.clearAssignedJob(
					actual,
					lease.id,
					before.version,
					LATER,
					1,
				),
			).toBe(false);
			expect(await store.assignedJob(actual)).toEqual(current);
			expect(
				await store.clearAssignedJob(
					actual,
					lease.id,
					current.version,
					LATER,
					1,
				),
			).toBe(true);
			expect(await store.assignedJob(actual)).toBeUndefined();
		} finally {
			sqlite?.close();
		}
	},
);

it.each(["sqlite", "relay-cache"])(
	"%s bills the first nanosecond after credit expiry",
	async (adapter) => {
		const config = configuration();
		const account = config.accounts[0];
		const offer = account?.offers[0];
		const [connection] = config.connections;
		if (!account || !offer || !connection) throw new Error("missing CI offer");
		Object.assign(connection, {
			isolatedOnly: false,
			acceptAllMatchingRepositoryJobs: false,
			dispatcherActorId: 1,
			bridgeRef: "main",
			bridgeWorkflow: "host.yml",
			bridgeSha: "a".repeat(40),
			allowedEvents: ["push"],
			allowedRefs: ["refs/heads/main"],
		});
		offer.provider = "github";
		offer.providerAccountId = "github-org";
		offer.backend = "gh-actions";
		offer.runsOn = "ubuntu-24.04";
		account.budgetMicros = 10_000;
		offer.budgetMicros = 10_000;
		offer.priceMicrosPerMinute = 100;
		offer.freeMinutes = 100;
		offer.validUntil = "2026-11-02T13:00:00Z";
		const sqlite =
			adapter === "sqlite"
				? new SqliteCiStore(":memory:", { providers: githubCiProviders })
				: undefined;
		try {
			const store = sqlite ?? openRelayCache(config).store;
			if (store instanceof SqliteCiStore) await store.configure(config, 0, NOW);
			else await store.markHoldsKnown(account.id, NOW);
			for (const [index, completion] of [
				"2026-11-02T08:00:00.000000000-05:00",
				"2026-11-02T13:00:00.000000001Z",
			].entries()) {
				const lease = await store.reserve(
					account,
					{ ...job(index + 1), isolatedRequired: false },
					NOW,
					1,
				);
				if (!lease) throw new Error("missing funded reservation");
				expect(lease.reservedFreeMinutes).toBeGreaterThan(0);
				const settled = await store.settle(
					lease.id,
					12 + index,
					1,
					"2026-11-02T13:01:00Z",
					undefined,
					completion,
				);
				expect([settled?.billedFreeMinutes, settled?.paidMicros]).toEqual(
					index === 0 ? [1, 0] : [0, 100],
				);
			}
		} finally {
			sqlite?.close();
		}
	},
);

it("reads a lease's events on SQLite through the lease index, never by walking the journal", async () => {
	const path = join(sqliteRoot, `${randomUUID()}.sqlite`);
	const store = new SqliteCiStore(path, { providers: githubCiProviders });
	const other = new DatabaseSync(path);
	try {
		const { revision } = await store.configure(configuration(), 0, NOW);
		const account = configuration().accounts[0];
		if (!account) throw new Error("fixture account");
		const lease = await store.reserve(account, job(1), NOW, revision);
		if (!lease) throw new Error("reservation");
		const query = { accountId: "hobo-labs", leaseId: lease.id, limit: 20 };
		expect(
			(await store.leaseEvents(query)).map((entry) => entry.event?.type),
		).toEqual(["ci.LeaseReserved"]);
		// The read is bound to the index: SQLite's own plan for it searches the
		// index for the lease and never scans the journal.
		const plan = other
			.prepare(
				"EXPLAIN QUERY PLAN SELECT seq, body FROM events INDEXED BY events_lease_type WHERE json_extract(body,'$.leaseId')=? AND json_extract(body,'$.accountId')=? ORDER BY seq DESC LIMIT ?",
			)
			.all(lease.id, "hobo-labs", 20)
			.map((step) => String(step.detail));
		expect(plan.join("\n")).toMatch(
			/SEARCH events USING INDEX events_lease_type/,
		);
		expect(plan.join("\n")).not.toMatch(/SCAN events/);
		// Without the index the read fails. It does not quietly fall back to a
		// walk of the whole journal, which would stop the host while it ran.
		other.exec("DROP INDEX events_lease_type");
		await expect(store.leaseEvents(query)).rejects.toThrow(/no such index/);
	} finally {
		other.close();
		store.close();
	}
});

it("reads an account's events on SQLite through the account index, never by walking the journal", async () => {
	const path = join(sqliteRoot, `${randomUUID()}.sqlite`);
	const store = new SqliteCiStore(path, { providers: githubCiProviders });
	const other = new DatabaseSync(path);
	try {
		await store.putControlRecord("first", "hobo-labs", "{}", NOW);
		const mine =
			"SELECT seq, body FROM events INDEXED BY events_account_seq WHERE json_extract(body,'$.accountId')=?";
		// SQLite's own plan for the newest read and for the cursor read: a
		// search of the account index, already in journal order.
		for (const [statement, values] of [
			[`${mine} ORDER BY seq DESC LIMIT ?`, ["hobo-labs", 11]],
			[`${mine} AND seq>? ORDER BY seq LIMIT ?`, ["hobo-labs", 0, 11]],
		] as const) {
			const plan = other
				.prepare(`EXPLAIN QUERY PLAN ${statement}`)
				.all(...values)
				.map((step) => String(step.detail))
				.join("\n");
			expect(plan).toMatch(/SEARCH events USING INDEX events_account_seq/);
			expect(plan).not.toMatch(/SCAN events|TEMP B-TREE/);
		}
		expect(
			(await store.eventsSince({ accountId: "hobo-labs", after: 0, limit: 10 }))
				.events.length,
		).toBe(1);
		// Without the index the read fails. It does not quietly fall back to a
		// walk of the whole journal, which would stop the host while it ran.
		other.exec("DROP INDEX events_account_seq");
		await expect(
			store.eventsSince({ accountId: "hobo-labs", after: 0, limit: 10 }),
		).rejects.toThrow(/no such index/);
		await expect(
			store.eventsSince({ accountId: "hobo-labs", limit: 10 }),
		).rejects.toThrow(/no such index/);
	} finally {
		other.close();
		store.close();
	}
});

it.each(["sqlite", "relay-cache"])(
	"%s keeps retirement bound to the originally claimed runner session",
	async (adapter) => {
		const config = configuration();
		const account = config.accounts[0];
		if (!account) throw new Error("missing isolated account");
		const sqlite =
			adapter === "sqlite"
				? new SqliteCiStore(":memory:", { providers: githubCiProviders })
				: undefined;
		try {
			const store = sqlite ?? openRelayCache(config).store;
			if (sqlite) await sqlite.configure(config, 0, NOW);
			const lease = await store.reserve(account, job(1), NOW, 1);
			if (!lease) throw new Error("missing isolated reservation");
			await store.transition(
				lease.id,
				["reserved"],
				(entry) => {
					entry.state = "uncertain";
					entry.sandboxName = `hobo-${entry.id}`;
					entry.sandboxSessionId = "original";
					entry.sandboxStage = "running";
				},
				"ci.DispatchUncertain",
				NOW,
			);
			const requestStop = (session: string) =>
				store.transition(
					lease.id,
					["uncertain"],
					(entry) => {
						entry.sandboxStage = "stopping";
						entry.sandboxSessionId = session;
					},
					"ci.SandboxStopRequested",
					LATER,
				);
			await expect(requestStop("other")).rejects.toThrow(
				"invalid isolated retirement transition",
			);
			await expect(store.get(lease.id)).resolves.toMatchObject({
				sandboxStage: "running",
				sandboxSessionId: "original",
			});
			await expect(requestStop("original")).resolves.toMatchObject({
				state: "uncertain",
				sandboxStage: "stopping",
				sandboxSessionId: "original",
			});
		} finally {
			sqlite?.close();
		}
	},
);

it("preserves consumed Vercel credits after native cache settlement", async () => {
	const config = configuration();
	const account = config.accounts[0];
	const offer = account?.offers[0];
	if (!account || !offer) throw new Error("missing worker account");
	account.budgetMicros = 100_000;
	Object.assign(offer, {
		provider: "vercel",
		providerAccountId: "team",
		backend: "sandbox",
		runsOn: "vercel-sandbox",
		budgetMicros: 100_000,
		sandboxPricing: create(SandboxPricingSchema, {
			vcpus: 1,
			memoryMb: 2048,
			cpuMicrosPerVcpuHour: 1,
			memoryMicrosPerGbHour: 1,
			creationMicros: 1,
			maxEgressBytes: 1,
			egressMicrosPerGb: 1,
			proxyMicrosPerGb: 1,
			proxyFixedMicros: 1,
			bootstrapFixedMicros: 1,
			networkHeadroomBytes: 1,
		}),
		sandboxAllowance: create(SandboxAllowanceSchema, { creations: 1 }),
	});
	const store = openRelayCache(config).store;
	await store.markHoldsKnown(account.id, NOW);
	const held = await store.reserve(account, job(1), NOW, 1);
	if (!held) throw new Error("missing Sandbox reservation");
	const started = await store.transition(
		held.id,
		["reserved"],
		(entry) => {
			entry.state = "running";
			entry.sandboxStage = "running";
			entry.sandboxName = "session";
			entry.sandboxSessionId = "vm-1";
			entry.sandboxCommandId = "cmd-1";
		},
		"ci.SandboxStarted",
		NOW,
	);
	if (!started) throw new Error("missing live Sandbox session");
	const receipt = await store.settleSandboxObserved(
		held.id,
		LATER,
		LATER,
		started,
		5,
		undefined,
		create(SandboxAllowanceSchema, { creations: 1 }),
	);
	expect(receipt?.sandboxUsedAllowance?.creations).toBe(1);
});
