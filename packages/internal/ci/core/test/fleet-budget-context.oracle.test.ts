import { parseBudgetPolicy } from "@hobo/core";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import { runnerFinancialModel } from "../../../providers/ci/runner-catalog/src/runner-financial-catalog.js";
import {
	balanceRunnerProviders,
	type RunnerBalanceInput,
	type RunnerProviderState,
} from "../src/runner-routing/index.js";

const now = "2026-11-10T12:00:00.000Z";
const basePolicy = parseBudgetPolicy({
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
function member(
	id: string,
	exposure: number,
	ceiling: number,
): RunnerProviderState {
	const base = runnerFinancialModel("github-hosted-private");
	if (!base) throw new Error("missing runner model");
	const { monthlyFreeMinutes: _credits, ...model } = base;
	return {
		model: { ...model, id, usdPerMinute: "0.000001" },
		enabled: true,
		healthy: true,
		activeJobs: 0,
		payer: "github:shared",
		payerExposureMicros: exposure,
		payerBudgetMicros: ceiling,
		commercial: { subscribed: true },
	};
}
const demand = {
	id: "job",
	minutes: 1,
	repository: {
		visibility: "private" as const,
		ownerType: "organization" as const,
	},
	forkPullRequest: false,
	needsDocker: false,
	isolationRequired: false,
};
const cases = [
	{
		name: "planning strict policy",
		phase: "plan",
		enforcement: "strict",
		exposureA: 0,
		exposureB: 0,
		ceiling: 10,
		expected: "admitted",
	},
	{
		name: "default planning phase",
		phase: "default",
		enforcement: "strict",
		exposureA: 0,
		exposureB: 0,
		ceiling: 10,
		expected: "admitted",
	},
	{
		name: "strict admission needs native bound",
		phase: "admit",
		enforcement: "strict",
		exposureA: 0,
		exposureB: 0,
		ceiling: 10,
		expected: "budget.policy.native-bound",
	},
	{
		name: "shared payer at ceiling",
		phase: "plan",
		enforcement: "conservative",
		exposureA: 1,
		exposureB: 5,
		ceiling: 6,
		expected: "admitted",
	},
	{
		name: "shared payer over ceiling",
		phase: "plan",
		enforcement: "conservative",
		exposureA: 1,
		exposureB: 5,
		ceiling: 5,
		expected: "fleet.payer-budget",
	},
	{
		name: "shared payer exposure reversed",
		phase: "plan",
		enforcement: "conservative",
		exposureA: 5,
		exposureB: 1,
		ceiling: 5,
		expected: "fleet.payer-budget",
	},
] as const;
const law = "fleet-budget-context";
oracleProperty({
	id: law,
	owns: [
		"src/runner-routing/balance.ts#balanceRunnerProviders",
		"src/runner-routing/balance.ts#policyContext",
	],
	law: {
		statement:
			"A strict policy permits conservative planning but refuses admission without a native bound. Multiple offers for one payer share its maximum existing exposure, and each reservation must fit that payer's ceiling.",
		authority:
			"packages/internal/core/kernel/src/ports/budget-policy.ts, strict native-bound enforcement; apps/site/src/pages/ci/fleet-balancing.md, policy admission",
		limits:
			"Two one-minute offers for the same payer, with distinct runner identities and bounded microdollar exposure.",
	},
	histories: cases,
	label: (h) => h.name,
	model: (h) => h.expected,
	driver(h, observe) {
		try {
			let request: RunnerBalanceInput = {
				members: [
					member("a", h.exposureA, h.ceiling),
					member("b", h.exposureB, h.ceiling),
				],
				demand,
				policy: { ...basePolicy, enforcement: h.enforcement },
				exposureMicros: 0,
				activeWork: 0,
				allowNewProviderAgreements: false,
				now,
			};
			if (h.phase !== "default") request = { ...request, phase: h.phase };
			const decision = balanceRunnerProviders(request);
			observe(
				"outcome",
				decision.selected ? "admitted" : decision.refusals[0]?.code,
			);
		} catch (error) {
			observe("outcome", String(error));
		}
	},
	check: (_h, trace, expected) =>
		differs("outcome", law, trace[0]?.value, expected) ?? pass,
	calibrations: [
		{
			name: "ignore shared exposure",
			law,
			history: { enumerated: 4 },
			corrupt: (trace) =>
				trace.map((entry) => ({ ...entry, value: "admitted" })),
		},
	],
});

const identityLaw = "fleet-runner-identity";
oracleProperty({
	id: identityLaw,
	owns: ["src/runner-routing/balance.ts#balanceRunnerProviders"],
	law: {
		statement:
			"Duplicate runner identities are refused before eligibility filtering, even when both runners are disabled.",
		authority:
			"packages/internal/ci/core/src/runner-routing/balance.ts, unique runner provider identities",
		limits: "Two runners with the same provider identity.",
	},
	histories: [{ enabled: true }, { enabled: false }],
	model: () => "runner provider ids must be unique",
	driver(h, observe) {
		const runner = { ...member("same", 0, 10), enabled: h.enabled };
		try {
			balanceRunnerProviders({
				members: [runner, runner],
				demand,
				policy: basePolicy,
				exposureMicros: 0,
				activeWork: 0,
				allowNewProviderAgreements: false,
				now,
			});
			observe("refusal", "accepted");
		} catch (error) {
			observe(
				"refusal",
				error instanceof Error ? error.message : "unknown error",
			);
		}
	},
	check: (_h, trace, expected) =>
		differs("refusal", identityLaw, trace[0]?.value, expected) ?? pass,
	calibrations: [
		{
			name: "allow duplicate disabled runners",
			law: identityLaw,
			history: { enumerated: 1 },
			corrupt: (trace) =>
				trace.map((entry) => ({ ...entry, value: "accepted" })),
		},
	],
});
