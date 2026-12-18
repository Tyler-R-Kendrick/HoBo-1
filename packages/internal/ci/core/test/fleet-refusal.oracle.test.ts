import { readFileSync } from "node:fs";
import { parseBudgetPolicy } from "@hobo/core";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import type { RunnerModelId } from "../../../providers/ci/runner-catalog/src/runner-financial-catalog.js";
import { runnerFinancialModel } from "../../../providers/ci/runner-catalog/src/runner-financial-catalog.js";
import {
	balanceRunnerProviders,
	RUNNER_REFUSAL_CODES,
	type RunnerBalanceInput,
	type RunnerDemand,
	type RunnerProviderState,
	type RunnerRefusalCode,
} from "../src/runner-routing/index.js";

const reference = readFileSync(
	new URL(
		"../../../../../apps/site/src/pages/reference/errors.md",
		import.meta.url,
	),
	"utf8",
);
const published = new Map(
	[
		...reference.matchAll(/^\| `(fleet\.[\w.-]+)` \| ([^|]+) \| ([^|]+) \|$/gm),
	].map(([, code, meaning, retry]) => [code, { meaning, retry }]),
);
const scenarios = [
	["fleet.disabled", "github-hosted-private", "enabled"],
	["fleet.unhealthy", "github-hosted-private", "circuit breaker"],
	["fleet.label-bound", "github-hosted-private", "queued on hobo"],
	["fleet.visibility", "github-hosted-private", "public"],
	["fleet.organization-only", "blacksmith-4vcpu", "organization"],
	["fleet.docker", "agent-box", "Docker"],
	["fleet.fork", "arc-remote", "fork"],
	["fleet.isolation", "arc-remote", "shared"],
	["fleet.machine", "github-hosted-private", "vCPU"],
	["fleet.runtime", "e2b-hobby-4vcpu", "minutes"],
	["fleet.evidence", "github-hosted-private", "observation"],
	["fleet.capacity", "github-hosted-private", "slots"],
	["fleet.agreement.new-denied", "depot-4vcpu", "paid provider account"],
	["fleet.payer-budget", "github-hosted-private", "payer"],
	["fleet.account-budget", "github-hosted-private", "account"],
	["fleet.postpaid", "github-hosted-private", "prepaid balance"],
	["fleet.prepaid-unverified", "blacksmith-4vcpu", "prepaid balance"],
] as const satisfies readonly [RunnerRefusalCode, RunnerModelId, string][];
const now = "2026-11-10T12:00:00Z";
const policy = parseBudgetPolicy({
	schemaVersion: "hobo.budget-policy/v1",
	tenantId: "tenant",
	budgetId: "ci",
	periodId: "nov",
	revision: "1",
	workloads: ["ci"],
	currency: "USD",
	limitMicros: 60000000,
	objective: "min-cost",
	enforcement: "conservative",
	periodKind: "manual",
	constraints: [],
});
function active(id: RunnerModelId): RunnerBalanceInput {
	const model = runnerFinancialModel(id);
	if (!model) throw new Error("missing catalog runner");
	return {
		members: [
			{
				model,
				enabled: true,
				healthy: true,
				activeJobs: 0,
				commercial: { subscribed: true, allowanceRemainingMinutes: "0" },
				payer: `${model.provider}:acme`,
				payerExposureMicros: 0,
			},
		],
		demand: {
			id: "org/repo:1:1",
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
		now,
	};
}
function withFault(
	input: RunnerBalanceInput,
	code: RunnerRefusalCode,
): RunnerBalanceInput {
	const [member] = input.members;
	if (!member) throw new Error("missing catalog member");
	const change = (fields: Partial<RunnerProviderState>) => ({
		...input,
		members: [{ ...member, ...fields }],
	});
	const job = (fields: Partial<RunnerDemand>) => ({
		...input,
		demand: { ...input.demand, ...fields },
	});
	switch (code) {
		case "fleet.disabled":
			return change({ enabled: false });
		case "fleet.unhealthy":
			return change({ healthy: false });
		case "fleet.label-bound":
			return job({ queuedOnLabel: "hobo" });
		case "fleet.visibility":
			return job({
				repository: { visibility: "public", ownerType: "organization" },
			});
		case "fleet.organization-only":
			return job({ repository: { visibility: "private", ownerType: "user" } });
		case "fleet.docker":
			return job({ needsDocker: true });
		case "fleet.fork":
			return job({ forkPullRequest: true });
		case "fleet.isolation":
			return job({ isolationRequired: true });
		case "fleet.machine":
			return job({ machine: { vcpus: 128 } });
		case "fleet.runtime":
			return job({ minutes: 61 });
		case "fleet.evidence":
			return change({
				model: {
					...member.model,
					evidence: { ...member.model.evidence, validUntil: input.now },
				},
			});
		case "fleet.capacity":
			return change({ concurrency: 1, activeJobs: 1 });
		case "fleet.agreement.new-denied":
			return change({ commercial: { subscribed: false } });
		case "fleet.payer-budget":
			return change({ payerBudgetMicros: 0 });
		case "fleet.account-budget":
			return { ...input, ceilingMicros: 0 };
		case "fleet.postpaid":
			return { ...input, spending: "prepaid-only" };
		case "fleet.prepaid-unverified":
			return {
				...change({ commercial: { subscribed: true } }),
				spending: "prepaid-only",
			};
	}
}
const law =
	"a refused fleet placement points to the documented reason and recovery condition";
oracleProperty({
	id: "fleet-refusal-reference",
	owns: [
		"src/runner-routing/balance.ts#RUNNER_REFUSAL_CODES",
		"src/runner-routing/balance.ts#balanceRunnerProviders",
	],
	law: {
		statement:
			"Each refused member produces an operator-facing reason and a published recovery instruction. An unchanged demand remains blocked while its cause persists; restoring eligibility admits the member.",
		authority:
			"site/src/pages/reference/errors.md, CI fleet refusals; site/src/pages/ci/fleet-balancing.md, placement eligibility and pricing",
		limits:
			"One real catalog member and one blocking condition at a time. Prices and organizational membership are held constant across the immediate retry.",
	},
	histories: scenarios.map(([code, id, reason]) => ({ code, id, reason })),
	label: (h) => h.code,
	model({ code, id }) {
		const row = published.get(code);
		if (!row) throw new Error(`undocumented fleet code: ${code}`);
		return {
			code,
			member: id,
			selected: false,
			reasonMatches: true,
			sameRetry: true,
			recovered: id,
			reference: row,
			queueMayRetry: [
				"fleet.unhealthy",
				"fleet.evidence",
				"fleet.capacity",
				"fleet.postpaid",
				"fleet.prepaid-unverified",
			].includes(code),
			complete: true,
		};
	},
	driver({ code, id, reason }, observe) {
		try {
			const fit = active(id),
				blocked = withFault(fit, code);
			const denied = balanceRunnerProviders(blocked),
				[entry] = denied.refusals;
			const advice = RUNNER_REFUSAL_CODES[code];
			observe("decision", {
				code: entry?.code,
				member: entry?.memberId,
				selected: !!denied.selected,
				reasonMatches: entry?.reason.includes(reason),
				sameRetry:
					balanceRunnerProviders(blocked).refusals[0]?.code === entry?.code,
				recovered: balanceRunnerProviders(fit).selected?.memberId,
				reference: advice,
				queueMayRetry: advice?.retry?.startsWith("Yes"),
				complete:
					Object.keys(RUNNER_REFUSAL_CODES).sort().join() ===
					[...published.keys()].sort().join(),
			});
		} catch (error) {
			observe("decision", { error: String(error) });
		}
	},
	check: (_h, trace, expected) =>
		differs("decision", law, trace[0]?.value, expected) ?? pass,
	calibrations: [
		{
			name: "advise retrying a fixed runner label",
			law,
			history: { enumerated: 2 },
			corrupt: (trace) =>
				trace.map((row) => ({
					...row,
					value: { ...Object(row.value), queueMayRetry: true },
				})),
		},
	],
});

const timeLaw =
	"the complete fleet reservation stays within the observed quote at provider precision";
const nanos = (minute: number, nano: number) =>
	`2026-11-10T12:${String(minute).padStart(2, "0")}:00.${String(nano).padStart(9, "0")}Z`;
const boundaries = [
	["one nanosecond short", 2, 2, false],
	["expiry exactly covers the job", 3, 3, true],
	["one nanosecond to spare", 2, 4, true],
	["observation one nanosecond in the future", 4, 4, false],
] as const;
oracleProperty({
	id: "fleet-provider-clock-precision",
	owns: [
		"src/runner-routing/balance.ts#ineligible",
		"src/runner-routing/pricing.ts#runnerEvidenceCovers",
	],
	law: {
		statement:
			"The observation must exist when placement begins and remain valid through the entire reserved minute, including its final fractional second.",
		authority:
			"packages/internal/ci/README.md, Routing and budgets; the published fleet.evidence refusal",
		limits:
			"One paid native runner, one fully funded minute, with the observation and its expiry one nanosecond on either side of the boundary.",
	},
	histories: boundaries.map(([label, observed, end, valid]) => ({
		label,
		observed,
		end,
		valid,
	})),
	label: (h) => h.label,
	model: (h) => ({
		admitted: h.valid,
		reason: h.valid ? null : "fleet.evidence",
	}),
	driver({ observed, end }, observe) {
		try {
			const fit = active("github-hosted-private"),
				[member] = fit.members;
			if (!member) throw new Error("missing runner");
			const result = balanceRunnerProviders({
				...fit,
				now: nanos(0, 3),
				members: [
					{
						...member,
						model: {
							...member.model,
							evidence: {
								...member.model.evidence,
								observedAt: nanos(0, observed),
								validUntil: nanos(1, end),
							},
						},
					},
				],
			});
			observe("eligibility", {
				admitted: !!result.selected,
				reason: result.refusals[0]?.code ?? null,
			});
		} catch (error) {
			observe("eligibility", { error: String(error) });
		}
	},
	check: (_h, trace, expected) =>
		differs("eligibility", timeLaw, trace[0]?.value, expected) ?? pass,
	calibrations: [
		{
			name: "ignore a nanosecond of unfunded runtime",
			law: timeLaw,
			history: { enumerated: 0 },
			corrupt: (trace) =>
				trace.map((row) => ({
					...row,
					value: { admitted: true, reason: null },
				})),
		},
	],
});

const evidenceLaw = "the quoted fleet evidence binds the exact validity window";
oracleProperty({
	id: "fleet-price-evidence-identity",
	owns: ["src/runner-routing/pricing.ts#runnerQuoteScenario"],
	law: {
		statement:
			"An equivalent timestamp representation retains the same quote identity. A one-nanosecond change to the observed or expiry instant changes the evidence carried by an admitted placement.",
		authority:
			"docs/design/ci-fleet-balancing.md, quote evidence; packages/internal/ci/README.md, routing and budgets",
		limits:
			"One USD price card, a fixed one-minute private job, unchanged payer and monthly allowance, and two fully funded windows.",
	},
	histories: [
		"timezone spelling",
		"fractional spelling",
		"later expiry",
		"earlier observation",
	] as const,
	model: (change) => ({
		bothAdmitted: true,
		same: change.endsWith("spelling"),
	}),
	driver(change, observe) {
		try {
			const fit = active("github-hosted-private"),
				[member] = fit.members;
			if (!member) throw new Error("missing funded runner");
			const quote = (observedAt: string, validUntil: string) =>
				balanceRunnerProviders({
					...fit,
					now: nanos(0, 5),
					members: [
						{
							...member,
							model: {
								...member.model,
								evidence: { ...member.model.evidence, observedAt, validUntil },
							},
						},
					],
				}).selected;
			const original = quote(nanos(0, 3), nanos(1, 5));
			const amended = quote(
				change === "earlier observation" ? nanos(0, 2) : nanos(0, 3),
				change === "timezone spelling"
					? "2026-11-10T13:01:00.000000005+01:00"
					: change === "fractional spelling"
						? "2026-11-10T12:01:00.00000000500Z"
						: change === "later expiry"
							? nanos(1, 6)
							: nanos(1, 5),
			);
			observe("rate evidence", {
				bothAdmitted: !!original && !!amended,
				same: original?.quoteHash === amended?.quoteHash,
			});
		} catch (error) {
			observe("rate evidence", { error: String(error) });
		}
	},
	check: (_h, trace, expected) =>
		differs("rate evidence", evidenceLaw, trace[0]?.value, expected) ?? pass,
	calibrations: [
		{
			name: "discard the changed nanosecond when hashing the price",
			law: evidenceLaw,
			history: { enumerated: 2 },
			corrupt: (trace) =>
				trace.map((entry) => ({
					...entry,
					value: { bothAdmitted: true, same: true },
				})),
		},
	],
});
