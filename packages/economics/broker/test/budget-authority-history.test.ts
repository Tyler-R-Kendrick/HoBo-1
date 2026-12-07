import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clone, create } from "@bufbuild/protobuf";
import { afterEach, describe, expect, it } from "vitest";
import {
	type BudgetAuthorityEvent,
	BudgetAuthorityEventSchema,
	BudgetEntitlementSchema,
	BudgetLedgerSnapshotSchema,
	createBudgetAdmissionAuthority,
	HostingQuoteSchema,
} from "../src/budget-authority.js";
import { createSqliteBudgetAdmissionAuthority } from "../src/budget-sqlite.js";

const NOW = "2026-10-30T12:00:00Z";
const directories: string[] = [];
afterEach(() => {
	for (const directory of directories.splice(0))
		rmSync(directory, { recursive: true, force: true });
});
function snapshot() {
	return create(BudgetLedgerSnapshotSchema, {
		identity: {
			tenantId: "tenant",
			budgetId: "shared",
			periodId: "p1",
			policyRevision: "v1",
		},
		limitMicros: 100,
		observedAt: "2026-10-30T00:00:00Z",
		validUntil: "2026-10-31T00:00:00Z",
		entitlements: [
			{
				bucketId: "credit",
				kind: "credit",
				unit: "micros",
				periodId: "p1",
				remainingUnits: 10,
				observedAt: "2026-10-30T00:00:00Z",
				validUntil: "2026-10-31T00:00:00Z",
			},
		],
	});
}
function multiUnitSnapshot() {
	const base = snapshot();
	const bucket = base.entitlements[0];
	if (!bucket) throw new Error("fixture bucket missing");
	base.entitlements = (["request", "runner-ms"] as const).map((unit, index) =>
		create(BudgetEntitlementSchema, {
			...bucket,
			bucketId: "shared",
			kind: "allowance",
			unit,
			remainingUnits: (index + 1) * 10,
		}),
	);
	return base;
}
function consume(authority: ReturnType<typeof createBudgetAdmissionAuthority>) {
	const current = authority.read(NOW);
	if (!current.identity) throw new Error("fixture identity missing");
	const quote = create(HostingQuoteSchema, {
		quoteId: "quote",
		yardId: "yard",
		providerId: "provider",
		ownerTenantId: "tenant",
		currency: "USD",
		totalMicros: 0,
		liabilityBoundMicros: 0,
		observedAt: "2026-10-30T00:00:00Z",
		validUntil: "2026-10-31T00:00:00Z",
		components: [{ name: "usage", costMicros: 0 }],
		requestDigest: "request",
		entitlementClaims: [
			{ bucketId: "credit", kind: "credit", unit: "micros", units: 10 },
		],
	});
	authority.reserve({
		reservationId: "work",
		requestDigest: quote.requestDigest,
		quote,
		identity: current.identity,
		expectedSeq: current.seq,
		now: NOW,
	});
	authority.settle("work", 0, {
		usageEvidenceRef: "final-usage",
		sourceStoppedEvidenceRef: "stopped",
		entitlementClaims: quote.entitlementClaims,
	});
}

const withPeriod = (periodId: string) => {
	const s = snapshot();
	if (!s.identity) throw new Error("fixture identity missing");
	s.identity.periodId = periodId;
	return s;
};
const withBucket = (
	mutate: (
		b: NonNullable<ReturnType<typeof snapshot>["entitlements"][number]>,
	) => void,
) => {
	const s = snapshot();
	const b = s.entitlements[0];
	if (!b) throw new Error("fixture bucket missing");
	mutate(b);
	return s;
};

describe("durable budget history fences", () => {
	it("retires period identity across revisions, independent SQLite handles, and failed commits", () => {
		const base = snapshot();
		base.spentMicros = 100;
		const mem = createBudgetAdmissionAuthority({ snapshot: base });
		mem.configure(withPeriod("p2"), 0, NOW);
		const revived = snapshot();
		if (!revived.identity) throw new Error("missing identity");
		revived.identity.policyRevision = "v2";
		expect(() => mem.configure(revived, 1, NOW)).toThrow("retired period");
		const revised = mem.read(NOW);
		if (!revised.identity) throw new Error("missing identity");
		revised.identity.policyRevision = "v2";
		revised.limitMicros = 200;
		mem.configure(revised, 1, NOW);
		mem.configure(withPeriod("p3"), 2, NOW);
		expect(mem.read(NOW)).toMatchObject({
			identity: { periodId: "p3" },
			spentMicros: 0,
		});
		expect(() => mem.configure(withPeriod("p2"), 3, NOW)).toThrow(
			"retired period",
		);

		const dir = mkdtempSync(join(tmpdir(), "hobo-budget-period-history-"));
		directories.push(dir);
		const opts = {
			path: join(dir, "budget.sqlite"),
			snapshot: snapshot(),
			now: () => NOW,
		};
		const first = createSqliteBudgetAdmissionAuthority(opts);
		const second = createSqliteBudgetAdmissionAuthority(opts);
		try {
			first.configure(withPeriod("p2"), 0, NOW);
			expect(() => second.configure(snapshot(), 1, NOW)).toThrow(
				"retired period",
			);
		} finally {
			first.close();
			second.close();
		}
		const reopened = createSqliteBudgetAdmissionAuthority(opts);
		try {
			expect(() => reopened.configure(snapshot(), 1, NOW)).toThrow(
				"retired period",
			);
			reopened.configure(withPeriod("p3"), 1, NOW);
			expect(reopened.read(NOW).identity?.periodId).toBe("p3");
		} finally {
			reopened.close();
		}

		const failing = createBudgetAdmissionAuthority({
			snapshot: snapshot(),
			commit() {
				throw new Error("durable write refused");
			},
		});
		expect(() => failing.configure(withPeriod("p2"), 0, NOW)).toThrow(
			"budget commit outcome uncertain",
		);
		expect(() => failing.read(NOW)).toThrow("budget commit outcome uncertain");
		const recovered = createBudgetAdmissionAuthority({ snapshot: snapshot() });
		recovered.configure(snapshot(), 0, NOW);
		recovered.configure(withPeriod("p2"), 1, NOW);
		expect(() => recovered.configure(snapshot(), 2, NOW)).toThrow(
			"retired period",
		);
	});

	it("preserves removed bucket depletion, SQLite/journal observation fences, and kindless rejection", () => {
		const dir = mkdtempSync(join(tmpdir(), "hobo-budget-bucket-history-"));
		directories.push(dir);
		const opts = {
			path: join(dir, "budget.sqlite"),
			snapshot: snapshot(),
			now: () => NOW,
		};
		const first = createSqliteBudgetAdmissionAuthority(opts);
		const second = createSqliteBudgetAdmissionAuthority(opts);
		let removedSeq: number;
		try {
			consume(first);
			const removed = second.read(NOW);
			expect(removed.entitlements[0]?.remainingUnits).toBe(0);
			removed.entitlements = [];
			second.configure(removed, removed.seq, NOW);
			removedSeq = first.read(NOW).seq;
		} finally {
			first.close();
			second.close();
		}
		const reopened = createSqliteBudgetAdmissionAuthority(opts);
		try {
			expect(() => reopened.configure(snapshot(), removedSeq, NOW)).toThrow(
				"entitlement observation",
			);
			reopened.configure(
				withBucket((b) => {
					b.remainingUnits = 0;
				}),
				removedSeq,
				NOW,
			);
			reopened.configure(
				withBucket((b) => {
					b.observedAt = "2026-10-30T01:00:00Z";
				}),
				removedSeq + 1,
				NOW,
			);
			expect(reopened.read(NOW).entitlements[0]?.remainingUnits).toBe(10);
		} finally {
			reopened.close();
		}

		for (const observedAt of [
			"2026-10-29T23:59:59Z",
			"2026-10-30T00:00:00Z",
			"2026-10-30T00:00:00+00:00",
		]) {
			const a = createBudgetAdmissionAuthority({ snapshot: snapshot() });
			consume(a);
			const rm = a.read(NOW);
			rm.entitlements = [];
			a.configure(rm, rm.seq, NOW);
			expect(() =>
				a.configure(
					withBucket((b) => {
						b.observedAt = observedAt;
					}),
					3,
					NOW,
				),
			).toThrow("entitlement observation");
		}

		for (const field of ["unit", "validUntil"] as const) {
			const a = createBudgetAdmissionAuthority({ snapshot: snapshot() });
			const rm = a.read(NOW);
			rm.entitlements = [];
			a.configure(rm, 0, NOW);
			const changed = withBucket((b) => {
				b[field] = field === "unit" ? "runner-ms" : "2026-11-01T00:00:00Z";
			});
			expect(() => a.configure(changed, 1, NOW)).toThrow(
				"entitlement observation",
			);
			if (!changed.entitlements[0]) throw new Error("missing bucket");
			changed.entitlements[0].observedAt = "2026-10-30T01:00:00Z";
			a.configure(changed, 1, NOW);
			expect(a.read(NOW).entitlements[0]?.[field]).toBe(
				changed.entitlements[0][field],
			);
		}

		let refuse = false;
		const journal: BudgetAuthorityEvent[] = [];
		const seeded = createBudgetAdmissionAuthority({
			snapshot: snapshot(),
			commit(e) {
				if (refuse) throw new Error("durable write refused");
				journal.push(e);
			},
		});
		const rm0 = seeded.read(NOW);
		rm0.entitlements = [];
		seeded.configure(rm0, 0, NOW);
		refuse = true;
		expect(() =>
			seeded.configure(
				withBucket((b) => {
					b.observedAt = "2026-10-30T01:00:00Z";
					b.remainingUnits = 20;
				}),
				1,
				NOW,
			),
		).toThrow("budget commit outcome uncertain");
		const replayOk = createBudgetAdmissionAuthority({
			snapshot: snapshot(),
			priorEvents: journal,
		});
		replayOk.configure(snapshot(), 1, NOW);
		expect(replayOk.read(NOW).entitlements[0]?.remainingUnits).toBe(10);

		const j2: BudgetAuthorityEvent[] = [];
		const guarded = createBudgetAdmissionAuthority({
			snapshot: snapshot(),
			commit: (e) => j2.push(e),
		});
		consume(guarded);
		const rm1 = guarded.read(NOW);
		rm1.entitlements = [];
		guarded.configure(rm1, rm1.seq, NOW);
		const removalEvt = j2.at(-1);
		if (!removalEvt?.snapshot) throw new Error("missing event");
		const forged = clone(BudgetAuthorityEventSchema, removalEvt);
		if (!forged.snapshot) throw new Error("missing snapshot");
		forged.snapshot.seq++;
		forged.snapshot.entitlements = snapshot().entitlements;
		expect(() =>
			createBudgetAdmissionAuthority({
				snapshot: snapshot(),
				priorEvents: [...j2, forged],
			}),
		).toThrow("entitlement observation");
		const p2 = guarded.read(NOW);
		if (!p2.identity) throw new Error("missing identity");
		p2.identity.periodId = "p2";
		guarded.configure(p2, p2.seq, NOW);
		const resetEvt = j2.at(-1);
		if (!resetEvt) throw new Error("missing reset");
		const revivedEvt = clone(BudgetAuthorityEventSchema, resetEvt);
		if (!revivedEvt.snapshot?.identity) throw new Error("missing snapshot");
		revivedEvt.snapshot.seq++;
		revivedEvt.snapshot.identity.periodId = "p1";
		expect(() =>
			createBudgetAdmissionAuthority({
				snapshot: snapshot(),
				priorEvents: [...j2, revivedEvt],
			}),
		).toThrow("retired period");

		const kindless = withBucket((b) => {
			b.kind = "";
		});
		expect(() =>
			createBudgetAdmissionAuthority({ snapshot: kindless }),
		).toThrow("entitlement scope");
		expect(() =>
			createBudgetAdmissionAuthority({ snapshot: kindless, priorEvents: [] }),
		).toThrow("entitlement scope");
	});

	it("keeps per-period, multi-unit, unit-lineage, and credit-vs-allowance history independent", () => {
		const a = createBudgetAdmissionAuthority({ snapshot: snapshot() });
		consume(a);
		const next = withPeriod("p2");
		if (!next.entitlements[0]) throw new Error("missing bucket");
		next.entitlements[0].periodId = "p2";
		a.configure(next, 2, NOW);
		const oldBucket = a.read(NOW);
		oldBucket.entitlements = snapshot().entitlements;
		expect(() => a.configure(oldBucket, 3, NOW)).toThrow(
			"entitlement observation",
		);

		const base = multiUnitSnapshot();
		const j: BudgetAuthorityEvent[] = [];
		const multi = createBudgetAdmissionAuthority({
			snapshot: base,
			commit: (e) => j.push(e),
		});
		const rm = multi.read(NOW);
		rm.entitlements = [];
		multi.configure(rm, 0, NOW);
		const ref = multiUnitSnapshot();
		const runner = ref.entitlements.find((r) => r.unit === "runner-ms");
		const req = multiUnitSnapshot().entitlements.find(
			(r) => r.unit === "request",
		);
		if (!runner || !req) throw new Error("missing fixtures");
		runner.observedAt = "2026-10-30T01:00:00Z";
		ref.entitlements = [runner];
		multi.configure(ref, 1, NOW);
		const restored = multi.read(NOW);
		req.observedAt = "2026-10-30T02:00:00Z";
		restored.entitlements.push(req);
		multi.configure(restored, 2, NOW);
		expect(
			createBudgetAdmissionAuthority({ snapshot: base, priorEvents: j }).read(
				NOW,
			).entitlements,
		).toMatchObject([
			{ unit: "runner-ms", remainingUnits: 20 },
			{ unit: "request", remainingUnits: 10 },
		]);

		const jNew: BudgetAuthorityEvent[] = [];
		const addUnit = createBudgetAdmissionAuthority({
			snapshot: base,
			commit: (e) => jNew.push(e),
		});
		addUnit.configure({ ...addUnit.read(NOW), entitlements: [] }, 0, NOW);
		addUnit.configure(
			{
				...addUnit.read(NOW),
				entitlements: [
					create(BudgetEntitlementSchema, {
						...req,
						unit: "scheduler-ms",
						remainingUnits: 30,
						observedAt: "2026-10-30T01:00:00Z",
					}),
				],
			},
			1,
			NOW,
		);
		expect(
			createBudgetAdmissionAuthority({
				snapshot: base,
				priorEvents: jNew,
			}).read(NOW).entitlements,
		).toMatchObject([{ unit: "scheduler-ms", remainingUnits: 30 }]);

		const jMig: BudgetAuthorityEvent[] = [];
		const mig = createBudgetAdmissionAuthority({
			snapshot: snapshot(),
			commit: (e) => jMig.push(e),
		});
		mig.configure({ ...mig.read(NOW), entitlements: [] }, 0, NOW);
		mig.configure(
			withBucket((b) => {
				b.unit = "runner-ms";
				b.remainingUnits = 20;
				b.observedAt = "2026-10-30T01:00:00Z";
			}),
			1,
			NOW,
		);
		mig.configure({ ...mig.read(NOW), entitlements: [] }, 2, NOW);
		expect(() => mig.configure(snapshot(), 3, NOW)).toThrow(
			"entitlement observation",
		);
		mig.configure(
			withBucket((b) => {
				b.remainingUnits = 30;
				b.observedAt = "2026-10-30T02:00:00Z";
			}),
			3,
			NOW,
		);
		expect(
			createBudgetAdmissionAuthority({
				snapshot: snapshot(),
				priorEvents: jMig,
			}).read(NOW).entitlements,
		).toMatchObject([{ unit: "micros", remainingUnits: 30 }]);

		const kindAuth = createBudgetAdmissionAuthority({
			snapshot: withBucket((b) => {
				b.bucketId = "shared";
				b.observedAt = "2026-10-30T01:00:00Z";
			}),
		});
		kindAuth.configure({ ...kindAuth.read(NOW), entitlements: [] }, 0, NOW);
		kindAuth.configure(
			withBucket((b) => {
				b.bucketId = "shared";
				b.kind = "allowance";
			}),
			1,
			NOW,
		);
		expect(kindAuth.read(NOW).entitlements[0]?.kind).toBe("allowance");
		expect(() =>
			kindAuth.configure(
				withBucket((b) => {
					b.bucketId = "shared";
				}),
				2,
				NOW,
			),
		).toThrow("entitlement observation");
	});
});
