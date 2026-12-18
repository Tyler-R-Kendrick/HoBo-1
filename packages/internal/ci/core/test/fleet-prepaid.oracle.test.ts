import { parseBudgetPolicy } from "@hobo/core";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import { runnerFinancialModel } from "../../../providers/ci/runner-catalog/src/runner-financial-catalog.js";
import {
	balanceRunnerProviders,
	type RunnerProviderState,
} from "../src/runner-routing/index.js";

const now = Date.UTC(2026, 10, 10, 12);
const policy = parseBudgetPolicy({
	schemaVersion: "hobo.budget-policy/v1",
	tenantId: "tenant",
	budgetId: "ci",
	periodId: "period",
	revision: "1",
	workloads: ["ci"],
	currency: "USD",
	limitMicros: 1_000_000,
	objective: "min-cost",
	enforcement: "conservative",
	periodKind: "manual",
	constraints: [],
});
type Case = Readonly<{
	name: string;
	rate: string;
	allowance?: string;
	remaining?: string;
	credit?: number;
	observed?: string;
	expected: string;
}>;
const cases: readonly Case[] = [
	{ name: "free without credit", rate: "0", expected: "selected" },
	{
		name: "included allowance",
		rate: "0.000001",
		allowance: "1",
		remaining: "1",
		expected: "selected",
	},
	{
		name: "unknown allowance",
		rate: "0.000001",
		allowance: "1",
		expected: "fleet.prepaid-unverified",
	},
	{ name: "no prepaid balance", rate: "0.000001", expected: "fleet.postpaid" },
	{
		name: "exact prepaid balance",
		rate: "0.000001",
		credit: 1,
		observed: new Date(now).toISOString(),
		expected: "selected",
	},
	{
		name: "insufficient prepaid balance",
		rate: "0.000001",
		credit: 0,
		observed: new Date(now).toISOString(),
		expected: "fleet.postpaid",
	},
	{
		name: "oldest valid balance",
		rate: "0.000001",
		credit: 1,
		observed: new Date(now - 3 * 60 * 60 * 1000).toISOString(),
		expected: "selected",
	},
	{
		name: "stale balance",
		rate: "0.000001",
		credit: 1,
		observed: new Date(now - 3 * 60 * 60 * 1000 - 1).toISOString(),
		expected: "fleet.prepaid-unverified",
	},
	{
		name: "future balance",
		rate: "0.000001",
		credit: 1,
		observed: new Date(now + 1).toISOString(),
		expected: "fleet.prepaid-unverified",
	},
	{
		name: "invalid timestamp",
		rate: "0.000001",
		credit: 1,
		observed: "invalid",
		expected: "fleet.prepaid-unverified",
	},
	{
		name: "negative credit",
		rate: "0.000001",
		credit: -1,
		observed: new Date(now).toISOString(),
		expected: "fleet.prepaid-unverified",
	},
	{
		name: "fractional credit",
		rate: "0.000001",
		credit: 1.5,
		observed: new Date(now).toISOString(),
		expected: "fleet.prepaid-unverified",
	},
	{
		name: "unbounded credit",
		rate: "0.000001",
		credit: Number.POSITIVE_INFINITY,
		observed: new Date(now).toISOString(),
		expected: "fleet.prepaid-unverified",
	},
];
const law = "prepaid-evidence-admission";
oracleProperty({
	id: law,
	owns: [
		"src/runner-routing/balance.ts#balanceRunnerProviders",
		"src/runner-routing/balance.ts#prepaidRefusal",
	],
	law: {
		statement:
			"Prepaid-only placement admits a free quote or a quote covered by fresh, finite whole-microdollar credit; unknown included allocation and invalid, future or older-than-three-hour balance evidence fail closed.",
		authority:
			"apps/site/src/pages/reference/errors.md, fleet.postpaid and fleet.prepaid-unverified; scripts/ci/README.md, prepaid capacity",
		limits:
			"One eligible, subscribed runner with a one-minute reservation and no competing constraints.",
	},
	histories: cases,
	label: (h) => h.name,
	model: (h) => h.expected,
	driver(h, observe) {
		const base = runnerFinancialModel("github-hosted-private");
		if (!base) throw new Error("missing runner model");
		const { monthlyFreeMinutes: _allowance, ...structural } = base;
		const model =
			h.allowance === undefined
				? { ...structural, usdPerMinute: h.rate }
				: {
						...structural,
						usdPerMinute: h.rate,
						monthlyFreeMinutes: h.allowance,
					};
		let member: RunnerProviderState = {
			model,
			enabled: true,
			healthy: true,
			activeJobs: 0,
			payer: "github:payer",
			payerExposureMicros: 0,
			commercial:
				h.remaining === undefined
					? { subscribed: true }
					: { subscribed: true, allowanceRemainingMinutes: h.remaining },
		};
		if (h.credit !== undefined)
			member = {
				...member,
				prepaid: {
					creditMicros: h.credit,
					observedAt: h.observed ?? "invalid",
				},
			};
		const result = balanceRunnerProviders({
			members: [member],
			demand: {
				id: "job",
				minutes: 1,
				repository: { visibility: "private", ownerType: "organization" },
				forkPullRequest: false,
				needsDocker: false,
				isolationRequired: false,
			},
			policy,
			exposureMicros: 0,
			activeWork: 0,
			allowNewProviderAgreements: false,
			now: new Date(now).toISOString(),
			spending: "prepaid-only",
		});
		observe(
			"admission",
			result.selected ? "selected" : result.refusals[0]?.code,
		);
	},
	check: (_h, trace, expected) =>
		differs("admission", law, trace[0]?.value, expected) ?? pass,
	calibrations: [
		{
			name: "accept stale credit",
			law,
			history: { enumerated: 7 },
			corrupt: (trace) =>
				trace.map((entry) => ({ ...entry, value: "selected" })),
		},
	],
});
