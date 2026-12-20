import { budgetThresholdSignalKey } from "@hobo/core/budget-scope";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import { scopedBudgetSignalUpdate } from "../src/budget-signal-admission.js";

const identity = {
	tenantId: "tenant",
	budgetId: "budget",
	periodId: "period",
	policyRevision: "r1",
};
const valid = {
	type: "budget.ThresholdCrossed",
	data: {
		tenantId: "tenant",
		identity,
		thresholdFraction: 0.5,
		budgetUsd: 100,
		thresholdUsd: 50,
		netSpentUsd: 60,
		cycle: 1,
		signalKey: budgetThresholdSignalKey(identity, 0.5, "crossed", 1),
		policyDigest: "a".repeat(64),
		crossed: true,
	},
};
const withData = (
	data: { [K in keyof typeof valid.data]?: (typeof valid.data)[K] | undefined },
) => ({
	...valid,
	data: { ...valid.data, ...data },
});
const histories = [
	{ name: "valid", fact: valid, accepted: true },
	{
		name: "exact threshold",
		fact: withData({ netSpentUsd: 50 }),
		accepted: true,
	},
	{
		name: "recovery",
		fact: {
			type: "budget.Recovered",
			data: {
				...valid.data,
				cycle: 2,
				crossed: false,
				netSpentUsd: 49,
				signalKey: budgetThresholdSignalKey(identity, 0.5, "recovered", 2),
			},
		},
		accepted: true,
	},
	{
		name: "reset",
		fact: {
			type: "budget.StateReset",
			data: {
				...valid.data,
				cycle: 0,
				crossed: false,
				netSpentUsd: 0,
				signalKey: budgetThresholdSignalKey(identity, 0.5, "reset", 0),
			},
		},
		accepted: true,
	},
	{
		name: "zero budget reset",
		fact: {
			type: "budget.StateReset",
			data: {
				...valid.data,
				budgetUsd: 0,
				thresholdUsd: 0,
				cycle: 0,
				crossed: true,
				netSpentUsd: 0,
				signalKey: budgetThresholdSignalKey(identity, 0.5, "reset", 0),
			},
		},
		accepted: true,
	},
	{
		name: "full fraction",
		fact: withData({
			thresholdFraction: 1,
			thresholdUsd: 100,
			netSpentUsd: 100,
			signalKey: budgetThresholdSignalKey(identity, 1, "crossed", 1),
		}),
		accepted: true,
	},
	{ name: "null signal", fact: null, accepted: false },
	{ name: "missing data", fact: { type: valid.type }, accepted: false },
	{
		name: "missing identity",
		fact: withData({ identity: undefined }),
		accepted: false,
	},
	{
		name: "foreign tenant",
		fact: withData({ tenantId: "other" }),
		accepted: false,
	},
	{
		name: "foreign scope tenant",
		fact: withData({ identity: { ...identity, tenantId: "other" } }),
		accepted: false,
	},
	{
		name: "foreign budget",
		fact: withData({ identity: { ...identity, budgetId: "other" } }),
		accepted: false,
	},
	{
		name: "foreign period",
		fact: withData({ identity: { ...identity, periodId: "other" } }),
		accepted: false,
	},
	{
		name: "foreign revision",
		fact: withData({ identity: { ...identity, policyRevision: "r2" } }),
		accepted: false,
	},
	{
		name: "missing fraction",
		fact: withData({ thresholdFraction: undefined }),
		accepted: false,
	},
	{
		name: "nonfinite fraction",
		fact: withData({ thresholdFraction: Infinity }),
		accepted: false,
	},
	{
		name: "zero fraction",
		fact: withData({ thresholdFraction: 0 }),
		accepted: false,
	},
	{
		name: "excess fraction",
		fact: withData({ thresholdFraction: 1.1 }),
		accepted: false,
	},
	{
		name: "missing cap",
		fact: withData({ budgetUsd: undefined }),
		accepted: false,
	},
	{
		name: "nonfinite cap",
		fact: withData({ budgetUsd: Infinity }),
		accepted: false,
	},
	{ name: "negative cap", fact: withData({ budgetUsd: -1 }), accepted: false },
	{
		name: "missing threshold",
		fact: withData({ thresholdUsd: undefined }),
		accepted: false,
	},
	{
		name: "nonfinite threshold",
		fact: withData({ thresholdUsd: Infinity }),
		accepted: false,
	},
	{
		name: "wrong threshold",
		fact: withData({ thresholdUsd: 51 }),
		accepted: false,
	},
	{
		name: "missing spend",
		fact: withData({ netSpentUsd: undefined }),
		accepted: false,
	},
	{
		name: "nonfinite spend",
		fact: withData({ netSpentUsd: Infinity }),
		accepted: false,
	},
	{
		name: "missing cycle",
		fact: withData({ cycle: undefined }),
		accepted: false,
	},
	{ name: "negative cycle", fact: withData({ cycle: -1 }), accepted: false },
	{ name: "fractional cycle", fact: withData({ cycle: 1.5 }), accepted: false },
	{
		name: "overflow cycle",
		fact: withData({ cycle: 4294967295 }),
		accepted: false,
	},
	{
		name: "missing key",
		fact: withData({ signalKey: undefined }),
		accepted: false,
	},
	{
		name: "missing digest",
		fact: withData({ policyDigest: undefined }),
		accepted: false,
	},
	{
		name: "wrong key",
		fact: withData({ signalKey: "wrong" }),
		accepted: false,
	},
	{
		name: "bad digest",
		fact: withData({ policyDigest: "bad" }),
		accepted: false,
	},
	{
		name: "missing crossed",
		fact: withData({ crossed: undefined }),
		accepted: false,
	},
	{
		name: "wrong crossed",
		fact: withData({ crossed: false }),
		accepted: false,
	},
	{
		name: "below threshold",
		fact: withData({ netSpentUsd: 49 }),
		accepted: false,
	},
	{
		name: "unsupported",
		fact: { ...valid, type: "budget.Other" },
		accepted: false,
	},
] as const;

oracleProperty({
	id: "budget-signal-admission",
	owns: ["src/budget-signal-admission.ts#scopedBudgetSignalUpdate"],
	law: {
		statement:
			"A threshold transition may change budget eligibility only when its scope, amounts, cycle, key and evidence agree.",
		authority:
			"docs/design/shared-budget-policy.md, Signals, observations and replay",
		limits:
			"One threshold transition; journal ordering and policy limits have separate Oracle laws.",
	},
	histories,
	work: { ratio: 1.04 },
	label: (history) => history.name,
	model(history) {
		if (history.accepted && history.fact) {
			const data = history.fact.data;
			if (data === undefined)
				throw new Error(`accepted history ${history.name} has no signal data`);
			return {
				result: {
					key: `broker:v2:${JSON.stringify([identity.tenantId, identity.budgetId, identity.periodId, identity.policyRevision])}:${data.thresholdFraction}`,
					watermark: Number(data.cycle) + 1,
					crossed: data.crossed,
				},
			};
		}
		const errors = new Map(
			Object.entries({
				"null signal": "invalid budget signal",
				"missing data": "invalid budget signal",
				"missing identity": "invalid or foreign budget signal identity",
				"foreign tenant": "invalid or foreign budget signal identity",
				"foreign scope tenant": "invalid or foreign budget signal identity",
				"foreign budget": "invalid or foreign budget signal identity",
				"foreign period": "invalid or foreign budget signal identity",
				"foreign revision": "invalid or foreign budget signal identity",
				"missing fraction": "invalid budget signal threshold",
				"nonfinite fraction": "invalid budget signal threshold",
				"zero fraction": "invalid budget signal threshold",
				"excess fraction": "invalid budget signal threshold",
				"missing cap": "invalid budget signal limit",
				"nonfinite cap": "invalid budget signal limit",
				"negative cap": "invalid budget signal limit",
				"missing threshold": "invalid budget signal threshold amount",
				"nonfinite threshold": "invalid budget signal threshold amount",
				"wrong threshold": "invalid budget signal threshold amount",
				"missing spend": "invalid budget signal spend",
				"nonfinite spend": "invalid budget signal spend",
				"missing cycle": "invalid budget signal cycle",
				"negative cycle": "invalid budget signal cycle",
				"fractional cycle": "invalid budget signal cycle",
				"overflow cycle": "invalid budget signal cycle",
				"missing key": "invalid budget signal evidence",
				"missing digest": "invalid budget signal evidence",
				"missing crossed": "invalid budget signal evidence",
				"wrong key": "budget signal identity, revision or reset mismatch",
				"bad digest": "budget signal identity, revision or reset mismatch",
				"wrong crossed": "budget signal state disagrees with threshold",
				"below threshold": "budget signal state disagrees with threshold",
				unsupported: "unsupported CI budget signal transition",
			}),
		);
		return { error: errors.get(history.name) };
	},
	driver(history, observe) {
		try {
			observe("admitted", {
				result: scopedBudgetSignalUpdate(history.fact as never, identity),
			});
		} catch (error) {
			observe("admitted", {
				error: error instanceof Error ? error.message : "unknown",
			});
		}
	},
	check(_history, trace, expected) {
		return (
			differs(
				"admitted",
				"scoped budget evidence",
				trace[0]?.value,
				expected,
			) ?? pass
		);
	},
});
