import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import { afterEach, describe, expect, it } from "vitest";
import {
	createNodeSqliteDriver,
	SqliteJournal,
} from "../../../../data/eventstore-sqlite/src/index.js";
import {
	type DeltaRecord,
	DeltaRecordSchema,
	type ReasonRecord,
	ReasonRecordSchema,
	ReconcileObservationRecordSchema,
	ReconcileStatus,
	RolloutStrategy,
	SetOrigin,
	type SetRecord,
	VerificationVerdict,
} from "../../src/_generated/cd_pb.js";
import {
	createHarnessRolloutEngine,
	HARNESS_LEDGER,
} from "../../src/adapters/harness.js";
import { CD_EVENTS, CD_STREAMS, DELTA_SCHEMA } from "../../src/events.js";
import type {
	CampId,
	CdContext,
	DeltaId,
	ReconcilerId,
	RolloutId,
} from "../../src/ports.js";
import { createInProcessTransport } from "../../src/reconcile/transport.js";
import { ROLLOUT_LEDGER } from "../../src/rollout/journal.js";
import { createRolloutOrchestrator } from "../../src/rollout/orchestrator.js";
import { createDesiredState, diffResolvedSets } from "../../src/sets/index.js";
import {
	createFakeArtifactStore,
	resolvedFor,
	SHOP_V1,
	SHOP_V2,
} from "../sets/fakes.js";
import {
	clock,
	context,
	FakeApprovals,
	FakeTraffic,
	FakeVerification,
	FakeWindows,
	MINUTE,
	promotion,
	RecordingTelemetry,
	spec,
	TENANT,
} from "./fakes.js";

const CAMP = "prod-a";
const PREVIOUS =
	"sha256:1111111111111111111111111111111111111111111111111111111111111111";
const FREIGHT =
	"sha256:2222222222222222222222222222222222222222222222222222222222222222";
const STORABLE = /^[a-z][a-z0-9]*\.[A-Z][A-Za-z0-9]*$/;

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

function campId(id: string): CampId {
	return id as CampId;
}

function openJournal(path: string, now: () => number): SqliteJournal {
	return new SqliteJournal(createNodeSqliteDriver({ path }), {
		clock: { now: () => new Date(now()).toISOString() },
	});
}

function world(journal: SqliteJournal, now: () => number) {
	const base = { store: journal, tenant: TENANT, now };
	const desired = createDesiredState({
		...base,
		artifacts: createFakeArtifactStore(),
	});
	const traffic = new FakeTraffic();
	const verification = new FakeVerification();
	const orchestrator = createRolloutOrchestrator({
		...base,
		engine: createHarnessRolloutEngine(base),
		traffic,
		verification,
		windows: new FakeWindows(),
		desired,
		approvals: new FakeApprovals(),
		telemetry: new RecordingTelemetry(),
	});
	const transport = createInProcessTransport({ ...base, desired });
	return { desired, traffic, verification, orchestrator, transport };
}

type World = ReturnType<typeof world>;

async function promote(
	w: World,
	id: string,
	freightId: string,
	resources: typeof SHOP_V1,
	ctx: CdContext,
): Promise<SetRecord> {
	const current = await w.desired.current(campId(CAMP));
	const before =
		current === undefined ? undefined : await w.desired.resolved(current);
	const resolved = resolvedFor(CAMP, resources);
	const delta: DeltaRecord = create(DeltaRecordSchema, {
		schemaVersion: DELTA_SCHEMA,
		deltaId: id,
		campId: CAMP,
		intent: "promote",
		freightId,
		baseSetId: current?.setId ?? "",
		changes: diffResolvedSets(before, resolved),
	});
	const opened = await w.desired.open(delta, ctx);
	if (!opened.ok) throw new Error(`open ${id} refused`);
	const applied = await w.desired.apply(
		{
			deltaId: id as DeltaId,
			gateDecisionId: `gate-${id}`,
			resolved,
			origin: SetOrigin.PROMOTION,
		},
		ctx,
	);
	if (!applied.ok) throw new Error(`apply ${id} refused`);
	return applied.value;
}

async function reportConverged(w: World, set: SetRecord, atMs: number) {
	await report(w, set, atMs, ReconcileStatus.CONVERGED);
}

async function report(
	w: World,
	set: SetRecord,
	atMs: number,
	status: ReconcileStatus,
	reasons: readonly ReasonRecord[] = [],
) {
	const reconcilerId = "rec-1" as ReconcilerId;
	const claimed = await w.transport.claim({
		reconcilerId,
		campId: campId(CAMP),
		holderId: "holder-1",
		ttlMs: 10 * MINUTE,
	});
	if (!claimed.ok) throw new Error("claim refused");
	const lease = claimed.value;
	const reported = await w.transport.report(
		lease,
		create(ReconcileObservationRecordSchema, {
			campId: CAMP,
			setId: set.setId,
			reconcilerId,
			fenceToken: lease.fence.toString(10),
			status,
			reasons: [...reasons],
			observedAt: new Date(atMs).toISOString(),
		}),
	);
	if (!reported.ok) throw new Error("report refused");
	await w.transport.release(lease);
}

async function types(journal: SqliteJournal, streamId: string) {
	const out: string[] = [];
	for await (const event of journal.read(streamId)) out.push(event.type);
	return out;
}

describe("rollout on a durable SQLite journal", () => {
	it("DesiredStateReader.status() folds the observation the reconcile transport reports", async () => {
		const dir = mkdtempSync(join(tmpdir(), "hobo-cd-durable-"));
		dirs.push(dir);
		const time = clock();
		const journal = openJournal(join(dir, "journal.sqlite"), time.now);
		const w = world(journal, time.now);
		const ctx = context(time.now);
		const set = await promote(w, "d-promote", FREIGHT, SHOP_V1, ctx);
		expect(await w.desired.status(campId(CAMP))).toBeUndefined();
		await reportConverged(w, set, time.now());
		const status = await w.desired.status(campId(CAMP));
		expect(status?.status).toBe(ReconcileStatus.CONVERGED);
		expect(status?.setId).toBe(set.setId);
		expect(status?.reconcilerId).toBe("rec-1");
		journal.close();
	});

	it("plan → run → rollback runs end to end and replays from the reopened journal", async () => {
		const dir = mkdtempSync(join(tmpdir(), "hobo-cd-durable-"));
		dirs.push(dir);
		const path = join(dir, "journal.sqlite");
		const time = clock();
		const journal = openJournal(path, time.now);
		const w = world(journal, time.now);
		const ctx = context(time.now);
		await promote(w, "d-previous", PREVIOUS, SHOP_V1, ctx);
		const promoted = await promote(w, "d-promote", FREIGHT, SHOP_V2, ctx);
		await reportConverged(w, promoted, time.now());
		w.verification.script = () => VerificationVerdict.FAIL;

		const planned = await w.orchestrator.plan(
			{
				promotion: promotion({
					targets: [CAMP],
					freight: FREIGHT,
					strategy: RolloutStrategy.CANARY,
				}),
				obligations: [],
				verification: spec(),
				stagePercents: [],
				windows: ["prod"],
			},
			ctx,
		);
		if (!planned.ok) throw new Error("plan refused");
		const ran = await w.orchestrator.run(planned.value, ctx);
		expect(ran.status).not.toBe("failed");
		const rolloutId = planned.value.rolloutId as RolloutId;
		for (let i = 0; i < 20; i += 1) {
			const snapshot = await w.orchestrator.get(rolloutId);
			if (snapshot?.status === "rolled-back" || snapshot?.status === "failed")
				break;
			time.advance(MINUTE);
			await w.orchestrator.tick(ctx);
		}

		const finished = await w.orchestrator.get(rolloutId);
		expect(finished?.status).toBe("rolled-back");
		expect(w.traffic.percents(CAMP).at(0)).toBeGreaterThan(0);
		expect(w.traffic.percents(CAMP).at(-1)).toBe(0);
		const opened = finished?.reasons.find(
			(r) => r.code === "rollback-delta-opened",
		);
		expect(opened).toBeDefined();
		const rollback = await w.desired.get((opened?.subject ?? "") as DeltaId);
		expect(rollback?.intent).toBe("rollback");
		expect(rollback?.freightId).toBe(PREVIOUS);
		expect(rollback?.baseSetId).toBe(promoted.setId);

		const ledger = await types(journal, ROLLOUT_LEDGER.stream(rolloutId));
		expect(ledger).toContain(ROLLOUT_LEDGER.rollbackStarted);
		expect(ledger.at(-1)).toBe(ROLLOUT_LEDGER.finished);
		for (const type of ledger) expect(type).toMatch(STORABLE);
		journal.close();

		const reopened = openJournal(path, time.now);
		const again = world(reopened, time.now);
		expect((await again.orchestrator.get(rolloutId))?.status).toBe(
			"rolled-back",
		);
		const status = await again.desired.status(campId(CAMP));
		expect(status?.setId).toBe(promoted.setId);
		expect(status?.status).toBe(ReconcileStatus.CONVERGED);
		reopened.close();
	});

	async function pilot(time: ReturnType<typeof clock>, journal: SqliteJournal) {
		const w = world(journal, time.now);
		const ctx = context(time.now);
		const previous = await promote(w, "d-previous", PREVIOUS, SHOP_V1, ctx);
		const promoted = await promote(w, "d-promote", FREIGHT, SHOP_V2, ctx);
		const planInput = {
			promotion: promotion({
				targets: [CAMP],
				freight: FREIGHT,
				strategy: RolloutStrategy.CANARY,
			}),
			obligations: [],
			verification: spec({ deadlineMs: 3 * 60 * MINUTE }),
			stagePercents: [],
			windows: ["prod"],
		};
		const planned = await w.orchestrator.plan(planInput, ctx);
		if (!planned.ok) throw new Error("plan refused");
		const rolloutId = planned.value.rolloutId as RolloutId;
		const drive = async (minutes: number) => {
			for (let i = 0; i < minutes; i += 1) {
				const snapshot = await w.orchestrator.get(rolloutId);
				if (snapshot?.status === "rolled-back" || snapshot?.status === "failed")
					return i;
				time.advance(MINUTE);
				await w.orchestrator.tick(ctx);
			}
			return minutes;
		};
		return {
			w,
			ctx,
			previous,
			promoted,
			planInput,
			planned: planned.value,
			rolloutId,
			drive,
		};
	}

	it.each(["rollout", "engine"] as const)(
		"refuses an unsupported %s history before resuming or compensating",
		async (which) => {
			const dir = mkdtempSync(join(tmpdir(), "hobo-cd-unsupported-"));
			dirs.push(dir);
			const time = clock();
			const journal = openJournal(join(dir, "journal.sqlite"), time.now);
			try {
				const p = await pilot(time, journal);

				if (which === "engine") await p.w.orchestrator.run(p.planned, p.ctx);
				const streamId =
					which === "engine"
						? HARNESS_LEDGER.stream(p.rolloutId)
						: ROLLOUT_LEDGER.stream(p.rolloutId);
				const eventType =
					which === "engine"
						? "cdrollout.EngineCommanded"
						: "cdrollout.Started";
				const { appended } = await journal.append(
					streamId,
					[
						{
							type: eventType,
							data: { at: new Date(time.now()).toISOString() },
						},
					],
					{
						expectedSeq: (await types(journal, streamId)).length,
						actor: p.ctx.principal,
						tenant: TENANT,
					},
				);
				const refusal = {
					code: "rollout-journal-unsupported",
					streamId,
					eventType,
					seq: appended[0]?.seq,
				};
				const history = async () =>
					Array.fromAsync(journal.readAll({ tenant: TENANT }));
				const recorded = await history();
				const { orchestrator, traffic, verification } = p.w;
				await expect(orchestrator.get(p.rolloutId)).rejects.toMatchObject(
					refusal,
				);
				await expect(
					orchestrator.plan(p.planInput, p.ctx),
				).rejects.toMatchObject(refusal);
				await expect(orchestrator.run(p.planned, p.ctx)).rejects.toMatchObject(
					refusal,
				);
				await expect(
					orchestrator.rollback(
						{ rolloutId: p.rolloutId, reason: "operator recovery" },
						p.ctx,
					),
				).rejects.toMatchObject(refusal);
				await expect(orchestrator.tick(p.ctx)).rejects.toMatchObject(refusal);
				expect(await history()).toEqual(recorded);
				expect(traffic.shifts).toEqual([]);
				expect(verification.started).toEqual([]);
			} finally {
				journal.close();
			}
		},
	);

	it("a failed pilot's compensation restores the predecessor Set instead of refusing delta-overlap", async () => {
		const dir = mkdtempSync(join(tmpdir(), "hobo-cd-durable-"));
		dirs.push(dir);
		const time = clock();
		const journal = openJournal(join(dir, "journal.sqlite"), time.now);
		const p = await pilot(time, journal);
		await reportConverged(p.w, p.promoted, time.now());
		p.w.verification.script = () => VerificationVerdict.FAIL;
		await p.w.orchestrator.run(p.planned, p.ctx);
		await p.drive(20);
		expect((await p.w.orchestrator.get(p.rolloutId))?.status).toBe(
			"rolled-back",
		);

		const before = await p.w.desired.resolved(p.promoted);
		const after = await p.w.desired.resolved(p.previous);
		const restoreId = "delta_promo1compensate0001";
		const opened = await p.w.desired.open(
			create(DeltaRecordSchema, {
				schemaVersion: DELTA_SCHEMA,
				deltaId: restoreId,
				campId: CAMP,
				intent: "rollback",
				freightId: PREVIOUS,
				baseSetId: p.promoted.setId,
				changes: diffResolvedSets(before, after),
			}),
			p.ctx,
		);
		expect(opened.ok ? [] : opened.reasons.map((r) => r.code)).toEqual([]);
		const restored = await p.w.desired.apply(
			{
				deltaId: restoreId as DeltaId,
				gateDecisionId: "gate-restore",
				resolved: after,
				origin: SetOrigin.ROLLBACK,
			},
			p.ctx,
		);
		expect(restored.ok).toBe(true);
		const current = await p.w.desired.current(campId(CAMP));
		expect(current?.freightId).toBe(PREVIOUS);
		const spec = await types(journal, CD_STREAMS.campSpec(CAMP));
		expect(spec.filter((t) => t === CD_EVENTS.DeltaRejected)).toHaveLength(1);
		journal.close();
	});

	it("a BLOCKED report fails the Camp promptly instead of waiting out the progress deadline", async () => {
		const dir = mkdtempSync(join(tmpdir(), "hobo-cd-durable-"));
		dirs.push(dir);
		const time = clock();
		const journal = openJournal(join(dir, "journal.sqlite"), time.now);
		const p = await pilot(time, journal);
		const blocked = create(ReasonRecordSchema, {
			code: "runner-image-pull-failed",
			message: "the runner image could not be pulled",
			remediation: "Fix the image reference and promote again.",
			subject: CAMP,
		});
		await report(p.w, p.promoted, time.now(), ReconcileStatus.BLOCKED, [
			blocked,
		]);
		await p.w.orchestrator.run(p.planned, p.ctx);
		const minutes = await p.drive(5);
		expect(minutes).toBeLessThan(5);
		const finished = await p.w.orchestrator.get(p.rolloutId);
		expect(finished?.status).toBe("rolled-back");
		const codes = finished?.reasons.map((r) => r.code) ?? [];
		expect(codes[0]).toBe("rollout-camp-blocked");
		expect(codes).toContain("rollback-delta-opened");
		expect(finished?.reasons[0]?.remediation).not.toBe("");
		expect(finished?.reasons[0]?.message).toContain(
			"the runner image could not be pulled",
		);
		expect(p.w.traffic.percents(CAMP).every((pct) => pct === 0)).toBe(true);
		journal.close();
	});
});
