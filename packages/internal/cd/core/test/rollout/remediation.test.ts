import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import { parseFenceToken } from "@hobo/core";
import { afterEach, expect, it, vi } from "vitest";
import {
	createNodeSqliteDriver,
	SqliteJournal,
} from "../../../../data/eventstore-sqlite/src/index.js";
import {
	ReconcileObservationRecordSchema,
	ReconcileStatus,
} from "../../src/_generated/cd_pb.js";
import type { ReconcilerId } from "../../src/ports.js";
import { isJsonObject } from "../../src/promotion/journal.js";
import {
	createDeliveryAdvisor,
	createSupervisedRemediation,
} from "../../src/rollout/index.js";
import { createReleaseMonitor } from "../../src/telemetry/observations.js";
import { resolvedFor } from "../promotion/doubles.js";
import { harness } from "../promotion/harness.js";
import {
	AGENT,
	APPROVER,
	camp,
	MINUTE,
	T0,
	TENANT,
} from "../promotion/store.js";
import { setId } from "../sets/fakes.js";

const dirs: string[] = [];
const databases: SqliteJournal[] = [];
afterEach(() => {
	for (const db of databases.splice(0)) db.close();
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});
const campId = camp("dev-1");
const binding = {
	tenant: TENANT,
	environment: campId,
	campId,
	agent: AGENT.id,
	owner: "owner",
	onCall: "incident-ops",
	verifyMs: 20000,
	incident: "f".repeat(64),
};
const old = `sha256:${"a".repeat(64)}`;
const fresh = `sha256:${"b".repeat(64)}`;
type Ports = Parameters<typeof createSupervisedRemediation>[1];
async function fixture() {
	const h = harness();
	const ctx = h.ctx(AGENT);
	const dir = mkdtempSync(join(tmpdir(), "remediation-"));
	dirs.push(dir);
	function open() {
		const db = new SqliteJournal(
			createNodeSqliteDriver({ path: join(dir, "journal.sqlite") }),
			{
				clock: { now: () => new Date(ctx.now()).toISOString() },
			},
		);
		databases.push(db);
		return db;
	}
	const db = open();
	function seed(freight: string) {
		h.freight.add(freight);
		const set = h.desired.seed(
			campId,
			freight,
			resolvedFor(campId, "alpha", freight),
		);
		set.environment = campId;
		set.resolvedSetDigest = freight;
		return setId(set.setId);
	}
	const predecessor = seed(old);
	const current = seed(fresh);
	const common = {
		tenant: TENANT,
		project: "shop",
		service: "api",
		environment: campId,
	};
	const release = {
		digest: old,
		version: "1",
		revision: "v1",
		commit: "d".repeat(40),
		ciRun: "42",
		promotionId: "original",
	};
	const monitor = createReleaseMonitor({
		...common,
		layer: "application",
		metric: "errors",
		deployment: {
			stationId: "station",
			yardId: "yard",
			region: "west",
			campId,
			provider: "test",
			baseline: release,
			candidate: {
				...release,
				version: "2",
				revision: "v2",
				digest: fresh,
				promotionId: "failed",
			},
		},
	});
	for (let i = 4; i >= 0; i--) {
		const atMs = T0 - i * MINUTE;
		const point = { atMs, traffic: 100, attributes: {}, value: 0, unit: "1" };
		const clock = { tenant: TENANT, now: () => atMs };
		await monitor.baseline(point, clock);
		await monitor.candidate({ ...point, value: 0.3 }, clock);
	}
	const checks = {
		ci: true,
		provenance: true,
		reversalTested: true,
		dataCompatible: true,
		capacity: true,
		window: true,
		posture: true,
		budget: true,
	};
	const desired: Ports["desired"] = {
		current: async (id) => {
			const value = await h.desired.current(id);
			return value ? { ...value, environment: campId } : undefined;
		},
		get: async (id) => h.desired.get(id),
		status: async (id) =>
			create(ReconcileObservationRecordSchema, {
				campId: id,
				setId: (await h.desired.current(id))?.setId ?? "",
				fenceToken: "3",
				status: ReconcileStatus.CONVERGED,
				observedAt: new Date(ctx.now()).toISOString(),
			}),
	};
	const advise = createDeliveryAdvisor({
		...common,
		campId,
		current,
		predecessor,
		policyDigest: old,
		monitor,
		desired,
		checks: async () => checks,
		limit: 0.01,
		minTraffic: 10,
	});
	const proposal = await advise(ctx);
	if (proposal.action !== "reverse")
		throw new Error("Missing reversal proposal");
	const { evidence } = proposal;
	const approval = {
		approvedBy: APPROVER.id,
		expiresAtMs: T0 + 30000,
		evidence,
	};
	const lease = {
		campId,
		holderId: "shared",
		reconcilerId: "crew" as ReconcilerId,
		fence: parseFenceToken(3n),
		expiresAtMs: T0 + 60000,
	};
	const guard = {
		reviewer: APPROVER,
		executor: { kind: "service" as const, id: "release-executor" },
		lease,
	};
	const rollback = vi.spyOn(h.service, "rollback");
	const ports: Ports = {
		journal: db,
		promotions: h.service,
		enabled: () => true,
		inspect: () => true,
		advise,
		desired,
		authorizeAndLease: async (_, __, apply) => apply(approval),
		current: () => guard,
		probe: async (id) => ({
			tenant: TENANT,
			campId: id,
			setId: (await h.desired.current(id))?.setId ?? "",
			freightId: old,
			observer: "probe",
			healthy: true,
			observedAtMs: ctx.now(),
		}),
	};
	const restart = () =>
		createSupervisedRemediation(binding, { ...ports, journal: open() });
	const service = createSupervisedRemediation(binding, ports);
	const attempt = () => service.attempt(evidence, ctx);
	const pages = () =>
		db.claimOutbox({
			limit: 10,
			leaseId: "pager",
			leaseFence: 1n,
			visibilityTimeoutMs: 60000,
		});
	return {
		h,
		service,
		attempt,
		ctx,
		rollback,
		current,
		predecessor,
		approval,
		ports,
		guard,
		restart,
		checks,
		evidence,
		pages,
		seed,
	};
}

it("uses the governed rollback and requires fresh Crew convergence and independent running app identity", async () => {
	const {
		h,
		attempt,
		ctx,
		service,
		rollback,
		current,
		predecessor,
		restart,
		ports,
		evidence,
		pages,
	} = await fixture();
	expect(await attempt()).toBe("accepted");
	expect(rollback).toHaveBeenCalledWith(
		expect.objectContaining({
			campId,
			expectedCurrentSetId: current,
			toSetId: predecessor,
			idempotencyKey: evidence,
		}),
		expect.objectContaining({
			principal: { kind: "service", id: "release-executor" },
		}),
	);
	expect(h.desired.applied).toHaveLength(1);
	expect(await service.verify(ctx)).toBe("accepted");
	h.clock.advance(1000);
	const probe = ports.probe;
	ports.probe = async (id, c) => ({
		...(await probe(id, c)),
		tenant: TENANT,
		campId,
		observer: "probe",
		healthy: true,
		freightId: fresh,
		observedAtMs: c.now(),
		setId: (await h.desired.current(id))?.setId ?? "",
	});
	expect(await service.verify(ctx)).toBe("accepted");
	ports.probe = probe;
	const status = ports.desired.status;
	ports.desired.status = async () => undefined;
	expect(await service.verify(ctx)).toBe("accepted");
	ports.desired.status = status;
	expect(await restart().verify(ctx)).toBe("verified");
	expect(await restart().attempt(evidence, ctx)).toBe("verified");
	expect((await service.timeline(ctx)).map((e) => e.state)).toEqual([
		"reserved",
		"accepted",
		"verified",
	]);
	expect(rollback).toHaveBeenCalledOnce();
	expect(pages()).toEqual([]);
});

it("holds on denial, self-approval, expiry, freeze, incompatible data, untested inverse, stale observations or revoked lease", async () => {
	const { h, attempt, approval, guard, checks, ports, service, ctx, rollback } =
		await fixture();
	const grant = ports.authorizeAndLease;
	ports.authorizeAndLease = async () => undefined;
	expect(await attempt()).toBe("held");
	ports.authorizeAndLease = grant;
	for (const approvedBy of [AGENT.id, binding.owner]) {
		approval.approvedBy = approvedBy;
		expect(await attempt()).toBe("held");
	}
	approval.approvedBy = APPROVER.id;
	approval.expiresAtMs = T0;
	expect(await attempt()).toBe("held");
	approval.expiresAtMs = T0 + 30000;
	for (const gate of [
		"window",
		"dataCompatible",
		"reversalTested",
		"budget",
	] as const) {
		checks[gate] = false;
		expect(await attempt()).toBe("held");
		checks[gate] = true;
	}
	ports.current = () => undefined;
	expect(await attempt()).toBe("held");
	ports.current = () => guard;
	h.clock.advance(MINUTE);
	expect(await attempt()).toBe("held");
	expect(rollback).not.toHaveBeenCalled();
	expect(await service.timeline(ctx)).toEqual([]);
});

it.each(["late", "denied", "lost", "race", "budget", "epoch"] as const)(
	"escalates once and blocks retry after %s",
	async (fault) => {
		const {
			h,
			ports,
			attempt,
			rollback,
			pages,
			seed,
			restart,
			ctx,
			evidence,
			guard,
			checks,
		} = await fixture();
		const execute = h.service.rollback.bind(h.service);
		if (fault === "budget" || fault === "epoch") {
			const commit = ports.journal.commit.bind(ports.journal);
			vi.spyOn(ports.journal, "commit").mockImplementationOnce(async (req) => {
				const result = await commit(req);
				if (fault === "budget") checks.budget = false;
				else guard.lease.fence = parseFenceToken(4n);
				return result;
			});
		} else {
			ports.promotions = {
				rollback: async (req, c) => {
					if (fault === "denied") h.gate.effect = "deny";
					if (fault === "race") seed(`sha256:${"e".repeat(64)}`);
					const result = await execute(req, c);
					if (fault === "late") h.clock.advance(31000);
					if (fault === "lost") throw new Error("private provider details");
					return result;
				},
			};
		}
		expect(await attempt()).toBe("escalated");
		expect(await restart().attempt(evidence, ctx)).toBe("escalated");
		expect(await restart().attempt("c".repeat(64), ctx)).toBe("held");
		expect(pages()).toHaveLength(1);
		expect(pages()).toHaveLength(0);
		expect(JSON.stringify(await restart().timeline(ctx))).not.toContain(
			"private",
		);
		if (
			fault === "race" ||
			fault === "budget" ||
			fault === "denied" ||
			fault === "epoch"
		)
			expect(h.desired.applied).toHaveLength(0);
		expect(rollback.mock.calls.length).toBeLessThanOrEqual(1);
	},
);

it("serializes competing actors and escalates inconclusive recovery once across watchdogs", async () => {
	const { h, ports, attempt, rollback, pages, restart, ctx } = await fixture();
	await Promise.all([attempt(), attempt()]);
	expect(rollback).toHaveBeenCalledOnce();
	ports.probe = async () => undefined;
	h.clock.advance(binding.verifyMs);
	expect(
		await Promise.all([restart().verify(ctx), restart().verify(ctx)]),
	).toEqual(["escalated", "escalated"]);
	expect(pages()).toHaveLength(1);
});

it("leaves ordinary deterministic rollback available when agents are disabled", async () => {
	const { h, ports, attempt, current, predecessor, rollback } = await fixture();
	ports.enabled = () => false;
	expect(await attempt()).toBe("held");
	expect(rollback).not.toHaveBeenCalled();
	expect(
		(
			await h.service.rollback(
				{
					campId,
					expectedCurrentSetId: current,
					toSetId: predecessor,
					idempotencyKey: "manual",
					reason: "operator rollback",
				},
				h.ctx(),
			)
		).ok,
	).toBe(true);
	expect(h.desired.applied).toHaveLength(1);
});

it("honors a freeze entered at the deterministic deployment gate", async () => {
	const { h, attempt, pages } = await fixture();
	h.gate.window = {
		open: false,
		rollbackAllowed: false,
		activeFreezes: [],
		overrides: [],
	};
	expect(await attempt()).toBe("escalated");
	expect(h.desired.applied).toHaveLength(0);
	expect(pages()).toHaveLength(1);
});

it("does not accept a verifier who executed the rollback or leak another tenant's journal", async () => {
	const { h, attempt, ports, service, ctx, guard } = await fixture();
	await expect(service.timeline({ ...ctx, tenant: "foreign" })).rejects.toThrow(
		"denied",
	);
	expect(await attempt()).toBe("accepted");
	h.clock.advance(1000);
	const original = ports.probe;
	ports.probe = async (id, c) => {
		const app = await original(id, c);
		return app && { ...app, observer: guard.executor.id };
	};
	expect(await service.verify(ctx)).toBe("accepted");
	ports.probe = original;
	expect(await service.verify(ctx)).toBe("verified");
	expect((await service.timeline(ctx)).at(-1)?.verification).toMatch(
		/^[a-f0-9]{64}$/,
	);
});

it("waits for the same Camp's canonical fence after restart and accepts a later Crew lease", async () => {
	const { attempt, ctx, guard, ports, restart, h, pages } = await fixture();
	guard.lease.fence = parseFenceToken(9007199254740993n);
	expect(await attempt()).toBe("accepted");
	h.clock.advance(1000);
	const status = ports.desired.status;
	const restored = await status(campId);
	if (!restored) throw new Error("Missing restored observation");
	for (const fenceToken of [
		"",
		"0",
		"-1",
		"+9007199254740993",
		"1e25",
		"09007199254740993",
		"9007199254740993 ",
		"9007199254740992",
		"999999999999999",
	]) {
		ports.desired.status = async () => ({ ...restored, fenceToken });
		expect(await restart().verify(ctx)).toBe("accepted");
	}
	const fenceToken = "10000000000000000";
	ports.desired.status = async () => ({
		...restored,
		fenceToken,
		campId: "other",
	});
	expect(await restart().verify(ctx)).toBe("accepted");
	ports.desired.status = async () => ({ ...restored, fenceToken });
	expect(await restart().verify(ctx)).toBe("verified");
	expect(
		(await restart().timeline(ctx)).map((entry) => entry.fenceFloor),
	).toEqual(Array(3).fill("9007199254740993"));
	expect(pages()).toEqual([]);
});

it("holds stale convergence until the deadline then escalates exactly once", async () => {
	const { attempt, ctx, restart, h, ports, pages } = await fixture();
	expect(await attempt()).toBe("accepted");
	h.clock.advance(1000);
	const status = ports.desired.status;
	const restored = await status(campId);
	if (!restored) throw new Error("Missing restored observation");
	ports.desired.status = async () => ({ ...restored, fenceToken: "2" });
	expect(await restart().verify(ctx)).toBe("accepted");
	h.clock.advance(binding.verifyMs);
	expect(await restart().verify(ctx)).toBe("escalated");
	expect(await restart().verify(ctx)).toBe("escalated");
	expect(pages()).toHaveLength(1);
});

it.each(["legacy", "missing", "malformed", "changed"])(
	"refuses %s reservation fence history without dispatching again",
	async (fault) => {
		const { attempt, ctx, ports, evidence, rollback } = await fixture();
		expect(await attempt()).toBe("accepted");
		const { journal } = ports;
		const service = createSupervisedRemediation(binding, {
			...ports,
			journal: {
				commit: journal.commit.bind(journal),
				async *read(stream) {
					for await (const row of journal.read(stream)) {
						if (fault === "legacy") yield { ...row, v: 1 };
						else if (row.seq === 1) yield row;
						else {
							if (!isJsonObject(row.data))
								throw new Error("Missing journal data");
							const data = { ...row.data };
							if (fault === "missing") delete data.fenceFloor;
							else data.fenceFloor = fault === "changed" ? "1" : "03";
							yield { ...row, data };
						}
					}
				},
			},
		});
		await expect(service.verify(ctx)).rejects.toThrow(
			/Remediation stream denied|Invalid remediation history/,
		);
		await expect(service.attempt(evidence, ctx)).rejects.toThrow(
			/Remediation stream denied|Invalid remediation history/,
		);
		expect(rollback).toHaveBeenCalledOnce();
	},
);
