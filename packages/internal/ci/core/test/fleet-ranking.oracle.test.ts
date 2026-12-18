import { parseBudgetPolicy } from "@hobo/core";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import { runnerFinancialModel } from "../../../providers/ci/runner-catalog/src/runner-financial-catalog.js";
import {
	balanceRunnerProviders,
	type RunnerCommercialState,
	type RunnerFinancialModel,
	type RunnerProviderState,
} from "../src/runner-routing/index.js";

const now = "2026-11-10T12:00:00.000Z";
const policy = parseBudgetPolicy({
	schemaVersion: "hobo.budget-policy/v1",
	tenantId: "tenant",
	budgetId: "ci",
	periodId: "period",
	revision: "1",
	workloads: ["ci"],
	currency: "USD",
	limitMicros: 1000000,
	objective: "min-cost",
	enforcement: "conservative",
	periodKind: "manual",
	constraints: [],
});
type Runner = Readonly<{
	rate: number;
	credits: number;
	active: number;
	ceiling?: number | undefined;
}>;
type Scenario = Readonly<{
	name: string;
	a: Runner;
	b: Runner;
	minutes: number;
	objective: "min-cost" | "maximize-credits";
	prepaid: boolean;
	reverse: boolean;
}>;
const zero: Runner = { rate: 0, credits: 0, active: 0, ceiling: 4 };
const credited: Runner = { rate: 1, credits: 1, active: 0, ceiling: 4 };
const paid: Runner = { rate: 1, credits: 0, active: 0, ceiling: 4 };
const cases: readonly Scenario[] = [
	{
		name: "credit breaks equal cost",
		a: zero,
		b: credited,
		minutes: 1,
		objective: "min-cost",
		prepaid: false,
		reverse: false,
	},
	{
		name: "credit breaks equal cost in reverse",
		a: zero,
		b: credited,
		minutes: 1,
		objective: "min-cost",
		prepaid: false,
		reverse: true,
	},
	{
		name: "credit objective beats cost",
		a: zero,
		b: credited,
		minutes: 2,
		objective: "maximize-credits",
		prepaid: false,
		reverse: false,
	},
	{
		name: "cost objective beats credit",
		a: zero,
		b: credited,
		minutes: 2,
		objective: "min-cost",
		prepaid: false,
		reverse: false,
	},
	{
		name: "lower price wins",
		a: paid,
		b: zero,
		minutes: 1,
		objective: "min-cost",
		prepaid: false,
		reverse: false,
	},
	{
		name: "equal offers preserve order",
		a: zero,
		b: zero,
		minutes: 1,
		objective: "min-cost",
		prepaid: false,
		reverse: true,
	},
	{
		name: "prepaid equal quotes choose lower load",
		a: { ...zero, active: 2 },
		b: { ...zero, active: 1 },
		minutes: 1,
		objective: "min-cost",
		prepaid: true,
		reverse: false,
	},
	{
		name: "prepaid load uses fraction of slots",
		a: { ...zero, active: 2, ceiling: 4 },
		b: { ...zero, active: 1, ceiling: 2 },
		minutes: 1,
		objective: "min-cost",
		prepaid: true,
		reverse: true,
	},
	{
		name: "prepaid without ceiling uses active count",
		a: { ...zero, active: 1, ceiling: undefined },
		b: { ...zero, active: 3, ceiling: 4 },
		minutes: 1,
		objective: "min-cost",
		prepaid: true,
		reverse: false,
	},
	{
		name: "prepaid exact credit allows paid quote",
		a: paid,
		b: paid,
		minutes: 1,
		objective: "min-cost",
		prepaid: true,
		reverse: true,
	},
];
const law = "runner-ranking-by-cost-credit-and-load";
oracleProperty({
	id: law,
	owns: [
		"src/runner-routing/balance.ts#balanceRunnerProviders",
		"src/runner-routing/balance.ts#loadOf",
	],
	law: {
		statement:
			"Eligible runners rank by cost or included credit according to the objective. Equal prepaid quotes prefer lower observed load; otherwise exact ties keep authored order.",
		authority:
			"apps/site/src/pages/ci/fleet-balancing.md, Ranking admitted providers; packages/internal/ci/core/src/runner-routing/balance.ts, prepaid-only placement",
		limits:
			"Two eligible one-payer runners with bounded whole-minute work and a fresh prepaid balance.",
	},
	histories: cases,
	label: (h) => h.name,
	model(h) {
		const entries = (
			h.reverse
				? [
						["b", h.b],
						["a", h.a],
					]
				: [
						["a", h.a],
						["b", h.b],
					]
		) as Array<[string, Runner]>;
		return entries
			.map(([id, r]) => ({
				id,
				charge: Math.max(0, h.minutes - r.credits) * r.rate,
				credit: r.credits > 0,
				load: r.ceiling === undefined ? r.active : r.active / r.ceiling,
			}))
			.sort((a, b) =>
				h.objective === "maximize-credits"
					? Number(b.credit) - Number(a.credit) ||
						a.charge - b.charge ||
						(h.prepaid ? a.load - b.load : 0)
					: a.charge - b.charge ||
						Number(b.credit) - Number(a.credit) ||
						(h.prepaid ? a.load - b.load : 0),
			)
			.map(({ id, charge, credit }) => ({ id, charge, credit }));
	},
	driver(h, observe) {
		const base = runnerFinancialModel("github-hosted-private");
		if (!base) throw new Error("missing runner model");
		const {
			monthlyFreeMinutes: _credits,
			concurrency: _ceiling,
			...structural
		} = base;
		function member(id: string, r: Runner): RunnerProviderState {
			let model: RunnerFinancialModel = {
				...structural,
				id,
				usdPerMinute: (r.rate / 1000000).toFixed(6),
			};
			if (r.credits)
				model = { ...model, monthlyFreeMinutes: String(r.credits) };
			if (r.ceiling !== undefined) model = { ...model, concurrency: r.ceiling };
			let commercial: RunnerCommercialState = { subscribed: true };
			if (r.credits)
				commercial = {
					...commercial,
					allowanceRemainingMinutes: String(r.credits),
				};
			return {
				model,
				enabled: true,
				healthy: true,
				activeJobs: r.active,
				payer: `github:${id}`,
				payerExposureMicros: 0,
				commercial,
				prepaid: { creditMicros: 100, observedAt: now },
			};
		}
		const a = member("a", h.a),
			b = member("b", h.b);
		try {
			const result = balanceRunnerProviders({
				members: h.reverse ? [b, a] : [a, b],
				demand: {
					id: "job",
					minutes: h.minutes,
					repository: { visibility: "private", ownerType: "organization" },
					forkPullRequest: false,
					needsDocker: false,
					isolationRequired: false,
				},
				policy: { ...policy, objective: h.objective },
				exposureMicros: 0,
				activeWork: 0,
				allowNewProviderAgreements: false,
				now,
				spending: h.prepaid ? "prepaid-only" : "budgeted",
			});
			observe(
				"ranking",
				result.ranking.map((r) => ({
					id: r.memberId,
					charge: r.incrementalBilledMicros,
					credit: r.usesAllowance,
				})),
			);
		} catch (error) {
			observe("ranking", { error: String(error) });
		}
	},
	check: (_h, trace, expected) =>
		differs("ranking", law, trace[0]?.value, expected) ?? pass,
	calibrations: [
		{
			name: "ignore prepaid load",
			law,
			history: { enumerated: 6 },
			corrupt: (trace) =>
				trace.map((entry) => ({
					...entry,
					value: Array.isArray(entry.value)
						? [...entry.value].reverse()
						: entry.value,
				})),
		},
	],
});
