import { expect, it, vi } from "vitest";
import { createIncidentRecovery } from "../../src/telemetry/index.js";
import {
	AGENT,
	clock,
	context,
	MemoryEventStore,
	MINUTE,
	TENANT,
} from "../authz/memory-store.js";

const release = {
	version: "v1",
	revision: "sensitive-revision",
	digest: `sha256:${"a".repeat(64)}`,
	commit: "b".repeat(40),
	ciRun: "sensitive-run",
	promotionId: "promotion",
};
const options = {
	tenant: TENANT,
	project: "billing",
	environment: "prod",
	service: "private-service",
	layer: "application",
	metric: "errors",
	deployment: {
		stationId: "station",
		campId: "camp",
		yardId: "yard",
		provider: "test",
		region: "west",
		candidate: release,
		baseline: { ...release, revision: "previous" },
	},
} as const;
const binding = {
	binding: "a".repeat(64),
	incident: "b".repeat(64),
	policy: "c".repeat(64),
	owner: "d".repeat(64),
	repository: "e".repeat(64),
	pullRequest: 19,
	limit: 20,
	tolerance: 1,
};
const receipt = "f".repeat(64);
const action = {
	kind: "action",
	receipt,
	actor: "a".repeat(64),
	decision: "d".repeat(64),
} as const;
type Ports = Parameters<typeof createIncidentRecovery>[2];
type Source = NonNullable<ReturnType<Ports["resolve"]>>;
type Input<T> = T extends Source
	? Omit<T, "scope" | "tenant" | "atMs" | "evidence">
	: never;
function fixture() {
	const time = clock(0);
	const store = new MemoryEventStore(time.now);
	const ctx = context(time.now);
	const destination = {
		tenant: TENANT,
		repository: binding.repository,
		private: true,
		canPublish: true,
	};
	const source = new Map<string, Source>();
	const resolve = vi.fn((ref: string) => source.get(ref));
	const ports: Ports = {
		store,
		authorize: () => true,
		resolve,
		destination: () => destination,
	};
	const fromStore = () => createIncidentRecovery(options, binding, ports);
	const recovery = fromStore();
	async function add(
		minute: number,
		fact: Input<Source>,
		tenant = TENANT,
		delay = 0,
	) {
		const atMs = minute * MINUTE;
		time.set(atMs + delay);
		const evidence = (source.size + 1).toString(16).padStart(64, "0");
		const row = {
			...fact,
			tenant,
			atMs,
			evidence,
			scope: recovery.scope,
			privateLog: "sensitive-stack",
		};
		source.set(evidence, row);
		await recovery.record(evidence, ctx);
		return evidence;
	}
	async function samples(start: number, count: number, value = 10) {
		for (let i = 0; i < count; i++)
			await add(start + i, { kind: "sample", value, traffic: 10 });
	}
	async function incident() {
		await samples(1, 5);
		await add(6, { kind: "alert", value: 45 });
		await add(6, { kind: "alert", value: 50 });
		await add(6, action);
	}
	async function verify(minute: number, actor = "e".repeat(64)) {
		const { window } = await recovery.postmortem(ctx);
		if (!window) throw new Error("Missing verification window");
		await add(minute, { kind: "verified", window, receipt, actor });
	}
	return {
		store,
		ctx,
		time,
		ports,
		resolve,
		recovery,
		destination,
		add,
		samples,
		incident,
		verify,
		fromStore,
	};
}
it("replays linked redacted evidence without repeating an action and coalesces two alerts into one issue proposal", async () => {
	const {
		incident,
		samples,
		recovery,
		ctx,
		verify,
		fromStore,
		store,
		resolve,
	} = fixture();
	await incident();
	const proposals = await Promise.all([
		recovery.propose(ctx),
		fromStore().propose(ctx),
	]);
	expect(proposals.map((p) => p.status).sort()).toEqual([
		"existing",
		"proposed",
	]);
	expect(proposals[0]?.issue).toEqual(proposals[1]?.issue);
	expect(proposals[0]?.issue.body).toContain("five consecutive");
	await samples(7, 4);
	expect((await recovery.postmortem(ctx)).recommendClosure).toBe(false);
	await samples(11, 1);
	expect((await recovery.postmortem(ctx)).residual).toBe(
		"verification-pending",
	);
	await expect(verify(11, action.actor)).rejects.toThrow("Unverified");
	await verify(11);
	const before = store.all.length;
	resolve.mockClear();
	const report = await recovery.postmortem(ctx);
	expect(await fromStore().postmortem(ctx)).toEqual(report);
	expect(report).toMatchObject({
		detectedAt: 6 * MINUTE,
		recoveredAt: 11 * MINUTE,
		alerts: 2,
		baseline: 10,
		current: 10,
		improvement: 40,
		recurrences: 0,
		fresh: true,
		recommendClosure: true,
		residual: "none",
		links: {
			pullRequest: 19,
			revision: release.commit,
			artifact: release.digest,
			owner: binding.owner,
			policy: binding.policy,
		},
	});
	expect(report.actions).toHaveLength(1);
	expect(store.all).toHaveLength(before);
	expect(resolve).not.toHaveBeenCalled();
	expect(
		JSON.stringify([report, proposals, store.all.map((e) => e.event.data)]),
	).not.toMatch(/sensitive|private-service|ops@acme/);
});
it("requires fresh independent verification after a recurrence or human reopen", async () => {
	const { incident, samples, recovery, ctx, verify, add, time } = fixture();
	await incident();
	const original = await recovery.propose(ctx);
	await samples(7, 5);
	await verify(11);
	await add(12, { kind: "alert", value: 48 });
	expect(await recovery.postmortem(ctx)).toMatchObject({
		recurrences: 1,
		recoveredAt: null,
		recommendClosure: false,
	});
	expect((await recovery.propose(ctx)).issue).toEqual(original.issue);
	await samples(13, 5);
	await verify(17);
	await expect(recovery.reopen(context(time.now, AGENT))).rejects.toThrow(
		"Human",
	);
	await recovery.reopen(ctx);
	expect(await recovery.postmortem(ctx)).toMatchObject({
		reopenedAt: 17 * MINUTE,
		recommendClosure: false,
	});
	await samples(18, 5);
	expect((await recovery.postmortem(ctx)).recommendClosure).toBe(false);
	await verify(22);
	expect((await recovery.postmortem(ctx)).recommendClosure).toBe(true);
	time.set(24 * MINUTE);
	expect(await recovery.postmortem(ctx)).toMatchObject({
		fresh: false,
		residual: "stale-source",
		recommendClosure: false,
	});
});
it("rejects unauthorized destinations, mismatched tenants, changed bindings and revoked access", async () => {
	const { incident, recovery, ctx, ports, add, destination } = fixture();
	await incident();
	for (const change of [
		{ tenant: "foreign" },
		{ private: false },
		{ canPublish: false },
		{ repository: "a".repeat(64) },
	]) {
		ports.destination = () => ({ ...destination, ...change });
		await expect(recovery.propose(ctx)).rejects.toThrow("denied");
	}
	expect((await recovery.postmortem(ctx)).proposed).toBe(false);
	await expect(
		recovery.postmortem({ ...ctx, tenant: "foreign" }),
	).rejects.toThrow("denied");
	await expect(add(7, { kind: "alert", value: 51 }, "foreign")).rejects.toThrow(
		"denied",
	);
	const altered = createIncidentRecovery(
		options,
		{ ...binding, policy: "a".repeat(64) },
		ports,
	);
	await expect(altered.postmortem(ctx)).rejects.toThrow("stream denied");
	ports.authorize = () => false;
	await expect(recovery.postmortem(ctx)).rejects.toThrow("denied");
});
it("does not infer recovery from missing intervals, baseline drift, stale inputs or zero traffic", async () => {
	const { incident, samples, recovery, ctx, add } = fixture();
	await incident();
	await samples(7, 3);
	await samples(11, 3);
	await samples(14, 1, 12);
	await samples(15, 4);
	expect((await recovery.postmortem(ctx)).recoveredAt).toBeNull();
	await expect(
		add(19, { kind: "sample", value: 10, traffic: 0 }),
	).rejects.toThrow("Unsupported");
	await expect(
		add(19, { kind: "sample", value: 10, traffic: 1 }, TENANT, 31000),
	).rejects.toThrow("Stale");
});
it("deduplicates evidence and withholds recovery without a pre-incident baseline", async () => {
	const { samples, recovery, ctx, add } = fixture();
	const evidence = await add(1, { kind: "alert", value: 75 });
	expect(await recovery.record(evidence, ctx)).toBe("duplicate");
	await samples(2, 5);
	expect(await recovery.postmortem(ctx)).toMatchObject({
		alerts: 1,
		residual: "baseline-missing",
		recommendClosure: false,
	});
});

it("rejects a rewritten proposal on replay and never appends a second issue", async () => {
	const { incident, recovery, ctx, store } = fixture();
	await incident();
	await recovery.propose(ctx);
	const row = store.all.at(-1)?.event;
	if (!row) throw new Error("Missing proposal");
	const replacement = "9".repeat(64);
	row.data = { kind: "proposed", atMs: ctx.now(), evidence: replacement };
	row.meta = { ...row.meta, idempotencyKey: replacement };
	const count = store.all.length;
	await expect(recovery.propose(ctx)).rejects.toThrow(
		"Invalid incident history",
	);
	expect(store.all).toHaveLength(count);
});
