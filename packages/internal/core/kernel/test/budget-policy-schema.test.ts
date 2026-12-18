import { describe, expect, it } from "vitest";
import type { JsonValue } from "../src/json.js";
import { parseBudgetPolicy } from "../src/ports/budget-policy.js";
import { vetRecord } from "./cue-vet.js";

const base = {
	schemaVersion: "hobo.budget-policy/v1",
	tenantId: "team",
	budgetId: "engineering",
	periodId: "period-1",
	revision: "r1",
	workloads: ["ci", "hosting"],
	currency: "USD",
	limitMicros: 0,
	objective: "min-cost",
	enforcement: "conservative",
	periodKind: "manual",
};
function check(document: JsonValue) {
	return vetRecord("budget_policy.cue", "#BudgetPolicyRecord", document);
}
describe("actual shared budget policy CUE contract", () => {
	it("rejects unpaired surrogates in identities and targets", () => {
		const invalid = String.fromCharCode(0xd800);
		for (const document of [
			{ ...base, tenantId: invalid },
			{
				...base,
				constraints: [
					{
						key: "work.count",
						workload: "ci",
						unit: "count",
						maximum: 1,
						target: invalid,
					},
				],
			},
		]) {
			expect(check(document).status).not.toBe(0);
			expect(() => parseBudgetPolicy(document)).toThrow();
		}
	});

	it("counts supplementary Unicode target characters like the authored contract", () => {
		const document = (length: number) => ({
			...base,
			constraints: [
				{
					key: "work.count",
					workload: "ci",
					unit: "count",
					maximum: 1,
					target: "😀".repeat(length),
				},
			],
		});
		expect(check(document(200)).status).toBe(0);
		expect(() => parseBudgetPolicy(document(200))).not.toThrow();
		expect(check(document(201)).status).not.toBe(0);
		expect(() => parseBudgetPolicy(document(201))).toThrow();
	});

	it("treats null constraints as invalid at both boundaries", () => {
		const document = { ...base, constraints: null };
		expect(check(document).status).not.toBe(0);
		expect(() => parseBudgetPolicy(document)).toThrow();
		expect(check(base).status).toBe(0);
		expect(() => parseBudgetPolicy(base)).not.toThrow();
	});

	it.each([
		base,
		{ ...base, enforcement: "strict", objective: "maximize-credits" },
		{
			...base,
			periodKind: "fixed-window",
			periodStartsAtMs: 1000,
			periodEndsAtMs: 2000,
		},
		{
			...base,
			constraints: [
				{ key: "ci.attempts", workload: "ci", unit: "count", maximum: 2 },
			],
		},
	])("accepts explicit portable authored controls %#", (document) => {
		const result = check(document);
		expect(result.error).toBeUndefined();
		expect(result.stderr).toBe("");
		expect(result.status).toBe(0);
	});
	it.each([
		{ ...base, limitMicros: -1 },
		{ ...base, limitMicros: 0.5 },
		{ ...base, limitMicros: 9007199254740992 },
		{ ...base, spentMicros: 0 },
		{ ...base, currency: "EUR" },
		{ ...base, enforcement: "optional" },
		{ ...base, periodKind: "fixed-window" },
		{
			...base,
			periodKind: "fixed-window",
			periodStartsAtMs: 2000,
			periodEndsAtMs: 1000,
		},
		{ ...base, periodEndsAtMs: 2000 },
		{
			...base,
			constraints: [{ key: "cost", workload: "ci", unit: "count", maximum: 2 }],
		},
	])("refuses incomplete or silently weakened policy %#", (document) => {
		const result = check(document);
		expect(result.error).toBeUndefined();
		expect(result.status).not.toBe(0);
	});
});
