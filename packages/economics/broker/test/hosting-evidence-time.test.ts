import { clone, create } from "@bufbuild/protobuf";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
	BudgetLedgerSnapshotSchema,
	createBudgetAdmissionAuthority,
	HostingQuoteSchema,
	validateBudgetSnapshot,
	validateHostingQuote,
} from "../src/budget-authority.js";
import {
	addFinancialMilliseconds,
	ceilFinancialMinutes,
	compareFinancialTime,
	validFinancialTime,
} from "../src/financial-time.js";

const observed = "2026-10-30T12:00:00Z";
const validUntil = "2026-10-31T00:00:00Z";
const instant = (nanos: number) =>
	`2026-10-30T12:00:00.${String(nanos).padStart(9, "0")}Z`;

function snapshot() {
	return create(BudgetLedgerSnapshotSchema, {
		identity: {
			tenantId: "tenant",
			budgetId: "budget",
			periodId: "p1",
			policyRevision: "v1",
		},
		limitMicros: 100,
		observedAt: observed,
		validUntil,
		entitlements: [
			{
				kind: "allowance",
				bucketId: "b",
				unit: "request",
				periodId: "p1",
				remainingUnits: 10,
				observedAt: observed,
				validUntil,
			},
		],
	});
}

function quote() {
	return create(HostingQuoteSchema, {
		quoteId: "q",
		yardId: "y",
		providerId: "p",
		ownerTenantId: "tenant",
		requestDigest: "r",
		currency: "USD",
		totalMicros: 1,
		liabilityBoundMicros: 1,
		components: [{ name: "work", costMicros: 1 }],
		observedAt: observed,
		validUntil,
	});
}

describe("hosting financial evidence time", () => {
	it("adds integer milliseconds without losing the sub-millisecond fraction", () => {
		expect(
			addFinancialMilliseconds("2026-10-30T17:30:00.123456789+05:30", -200),
		).toBe("2026-10-30T11:59:59.923456789Z");
		expect(() => addFinancialMilliseconds("2026-09-31T00:00:00Z", 1)).toThrow(
			/invalid/iu,
		);
		expect(() => addFinancialMilliseconds(observed, 0.5)).toThrow(/invalid/iu);
		fc.assert(
			fc.property(
				fc.integer({ min: 0, max: 999_999_999 }),
				fc.integer({ min: -10_000, max: 10_000 }),
				(nanos, milliseconds) => {
					const shifted = addFinancialMilliseconds(
						instant(nanos),
						milliseconds,
					);
					const expectedNanos =
						BigInt(Date.parse(observed)) * 1_000_000n +
						BigInt(nanos) +
						BigInt(milliseconds) * 1_000_000n;
					const wholeMillis = expectedNanos / 1_000_000n;
					const remainder = String(expectedNanos % 1_000_000n).padStart(6, "0");
					const expected = `${new Date(Number(wholeMillis)).toISOString().slice(0, -1)}${remainder}Z`;
					expect(compareFinancialTime(shifted, expected)).toBe(0);
				},
			),
			{ seed: 614511, numRuns: 500 },
		);
	});
	it("rounds exact elapsed intervals up to whole minutes", () => {
		expect(
			ceilFinancialMinutes(
				"2026-10-30T12:00:00.0000001Z",
				"2026-10-30T12:01:00.0000009Z",
			),
		).toBe(2);
		expect(
			ceilFinancialMinutes(
				"2026-10-30T12:00:00.0000009Z",
				"2026-10-30T12:01:00.0000001Z",
			),
		).toBe(1);
		expect(() =>
			ceilFinancialMinutes(
				"2026-10-30T12:00:00.0000009Z",
				"2026-10-30T12:00:00.0000001Z",
			),
		).toThrow(/interval/iu);
		fc.assert(
			fc.property(
				fc.integer({ min: 0, max: 999_999 }),
				fc.integer({ min: 0, max: 180_000 }),
				fc.integer({ min: 0, max: 999_999 }),
				(startNanos, durationMs, endNanos) => {
					const baseNanos = BigInt(Date.parse(observed)) * 1_000_000n;
					const startNs = baseNanos + BigInt(startNanos);
					const finishNs =
						baseNanos + BigInt(durationMs) * 1_000_000n + BigInt(endNanos);
					if (finishNs < startNs) return;
					const encode = (value: bigint) =>
						`${new Date(Number(value / 1_000_000n)).toISOString().slice(0, -1)}${String(value % 1_000_000n).padStart(6, "0")}Z`;
					const expected = Number(
						(finishNs - startNs + 59_999_999_999n) / 60_000_000_000n,
					);
					expect(ceilFinancialMinutes(encode(startNs), encode(finishNs))).toBe(
						expected,
					);
				},
			),
			{ seed: 614514, numRuns: 500 },
		);
	});

	it("enforces observation/expiry sub-millisecond ordering, offset equality, and impossible dates", () => {
		const [t1, t5, t9] = [instant(100), instant(500), instant(900)];
		expect(() =>
			validateHostingQuote({ ...quote(), observedAt: t9 }, t1),
		).toThrow();
		expect(() =>
			validateBudgetSnapshot({ ...snapshot(), observedAt: t9 }, t1),
		).toThrow();
		const expCand = { ...quote(), observedAt: t1, validUntil: t9 };
		expect(() => validateHostingQuote(expCand, t5)).not.toThrow();
		expect(() =>
			validateHostingQuote({ ...expCand, validUntil: t1 }, t5),
		).toThrow();

		const offCand = {
			...quote(),
			observedAt: "2026-10-30T13:00:00.0000001+01:00",
		};
		expect(() => validateHostingQuote(offCand, t1)).not.toThrow();
		expect(() => validateHostingQuote(offCand, instant(99))).toThrow();
		expect(
			compareFinancialTime(
				"2026-10-31T00:30:00+01:00",
				"2026-10-30T23:30:00.000Z",
			),
		).toBe(0);

		for (const bad of [
			"2026-02-30T00:00:00Z",
			"2026-10-30T24:00:00Z",
			"2026-10-30T12:00:00+24:00",
			"2026-10-30T12:00:00",
		]) {
			expect(validFinancialTime(bad)).toBe(false);
		}
		const impossible = "2026-02-30T00:00:00Z";
		const end = "2026-03-04T00:00:00Z";
		expect(() =>
			validateHostingQuote(
				{ ...quote(), observedAt: impossible, validUntil: end },
				"2026-03-03T00:00:00Z",
			),
		).toThrow();
		expect(() =>
			validateBudgetSnapshot(
				{
					...snapshot(),
					observedAt: impossible,
					validUntil: end,
					entitlements: [],
				},
				"2026-03-03T00:00:00Z",
			),
		).toThrow();
	});

	it("rejects equivalent/older reconfigure observations and accepts genuinely newer ones", () => {
		for (const eq of [
			"2026-10-30T12:00:00.000Z",
			"2026-10-30T13:00:00+01:00",
		]) {
			const init = snapshot();
			const auth = createBudgetAdmissionAuthority({ snapshot: init });
			const next = clone(BudgetLedgerSnapshotSchema, init);
			next.observedAt = eq;
			next.spentMicros = 1;
			expect(() =>
				auth.configure(next, init.seq, "2026-10-30T13:00:00Z"),
			).toThrow();
		}
		const i2 = snapshot();
		const a2 = createBudgetAdmissionAuthority({ snapshot: i2 });
		const n2 = clone(BudgetLedgerSnapshotSchema, i2);
		if (!n2.entitlements[0]) throw new Error("fixture missing entitlement");
		n2.entitlements[0].observedAt = "2026-10-30T12:00:00.000Z";
		n2.entitlements[0].remainingUnits = 11;
		expect(() => a2.configure(n2, i2.seq, "2026-10-30T13:00:00Z")).toThrow(
			/entitlement observation/u,
		);

		const i3 = snapshot();
		i3.observedAt = instant(100);
		if (!i3.entitlements[0]) throw new Error("fixture missing entitlement");
		i3.entitlements[0].observedAt = instant(100);
		const a3 = createBudgetAdmissionAuthority({ snapshot: i3 });
		const n3 = clone(BudgetLedgerSnapshotSchema, i3);
		n3.observedAt = instant(900);
		n3.spentMicros = 1;
		if (!n3.entitlements[0]) throw new Error("fixture missing entitlement");
		n3.entitlements[0].observedAt = instant(900);
		n3.entitlements[0].remainingUnits = 11;
		expect(() => a3.configure(n3, i3.seq, instant(1000))).not.toThrow();

		const i4 = snapshot();
		i4.observedAt = instant(900);
		const a4 = createBudgetAdmissionAuthority({ snapshot: i4 });
		const n4 = clone(BudgetLedgerSnapshotSchema, i4);
		n4.observedAt = instant(100);
		n4.spentMicros = 1;
		expect(() => a4.configure(n4, i4.seq, instant(1000))).toThrow(
			/newer observation/u,
		);
	});

	it("orders generated fractional seconds and exact quote timestamps across offsets", () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 0, max: 999_999 }),
				fc.integer({ min: 0, max: 999_999 }),
				(sample, now) => {
					const cand = { ...quote(), observedAt: instant(sample) };
					const fn = () => validateHostingQuote(cand, instant(now));
					if (sample <= now) expect(fn).not.toThrow();
					else expect(fn).toThrow();
				},
			),
			{ seed: 614506, numRuns: 500 },
		);
		fc.assert(
			fc.property(
				fc.integer({ min: 0, max: 999_999_999 }),
				fc.integer({ min: 0, max: 999_999_999 }),
				fc.integer({ min: -10, max: 10 }),
				fc.integer({ min: -10, max: 10 }),
				(left, right, lo, ro) => {
					const at = (nanos: number, offset: number) =>
						`2026-10-30T${String(12 + offset).padStart(2, "0")}:00:00.${String(nanos).padStart(9, "0")}${offset < 0 ? "-" : "+"}${String(Math.abs(offset)).padStart(2, "0")}:00`;
					expect(compareFinancialTime(at(left, lo), at(right, ro))).toBe(
						Math.sign(left - right),
					);
				},
			),
			{ seed: 614507, numRuns: 1000 },
		);
	});
});
