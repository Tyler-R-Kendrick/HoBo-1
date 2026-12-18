import { create, type JsonObject } from "@bufbuild/protobuf";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import * as fc from "fast-check";
import { githubCiProviders as oracleProviders } from "../../../providers/ci/runner-catalog/src/provider-contracts.js";
import { AccountSchema } from "../src/_generated/ci_pb.js";
import {
	ciQueueBudgetMs,
	effectiveCiAccount,
	parseCiPolicy,
} from "../src/policy.js";

const cap = fc.constantFrom(0, 1, 50, 100, 1000);
const policyCase = fc.record({
	authority: fc.constantFrom(
		"local",
		"attach",
		"same",
		"rotate",
		"drop",
		"other tenant",
		"other budget",
		"other account",
	),
	runtime: cap,
	desired: cap,
	shared: cap,
	objective: fc.constantFrom("min-cost", "maximize-credits"),
	allowAtHalf: fc.boolean(),
	allowAtFull: fc.boolean(),
	half: fc.boolean(),
	full: fc.boolean(),
	reverse: fc.boolean(),
});
const providers = [
	"matched",
	"disabled-runtime",
	"disabled-policy",
	"wrong-provider",
	"wrong-connection",
	"wrong-label",
	"undeclared",
];
function commonBudget(limitMicros: number, objective = "min-cost"): JsonObject {
	return {
		schemaVersion: "hobo.budget-policy/v1",
		tenantId: "tenant",
		budgetId: "ci",
		periodId: "period",
		revision: "r1",
		workloads: ["ci", "hosting"],
		currency: "USD",
		limitMicros,
		objective,
		enforcement: "conservative",
		periodKind: "manual",
		constraints: [],
	};
}
const eligibilityLaw = "effective CI funding and eligibility";
oracleProperty({
	id: "ci-effective-budget-policy",
	owns: ["src/policy.ts#effectiveCiAccount"],
	law: {
		statement:
			"The active account keeps the tightest applicable spending cap and its runtime bindings. Only a matching enabled provider explicitly allowed by the highest active threshold may execute. A shared authority may roll its period or revision but cannot be dropped or reassigned.",
		authority:
			"packages/internal/ci/README.md, CI policy; packages/ci-gh-actions/README.md, budget routing",
		limits:
			"Checks the resolved account before routing. Price ranking and provider dispatch are separate.",
	},
	histories: {
		arbitrary: policyCase,
		fixedSeeds: [10437],
		runs: 80,
		bases: 1,
		states: ["higher threshold wins", "stale period ignored"],
		constructed: [
			{
				name: "higher allow list overrides lower pause",
				enters: ["higher threshold wins"],
				build: (h) => ({
					...h,
					authority: "same",
					half: true,
					full: true,
					allowAtHalf: false,
					allowAtFull: true,
					reverse: true,
				}),
			},
			{
				name: "prior period marks do not carry forward",
				enters: ["stale period ignored"],
				build: (h) => ({
					...h,
					authority: "rotate",
					half: false,
					full: false,
					allowAtFull: false,
					allowAtHalf: false,
				}),
			},
		],
	},
	model(h) {
		if (
			["other account", "drop", "other tenant", "other budget"].includes(
				h.authority,
			)
		)
			return "refused";
		const shared = h.authority !== "local";
		const permitted =
			!shared || (h.full ? h.allowAtFull : h.half ? h.allowAtHalf : true);
		return {
			enabled: permitted ? ["matched"] : [],
			budget: Math.min(h.runtime, h.desired, shared ? h.shared : Infinity),
			objective: h.objective,
			shared: shared ? commonBudget(h.shared, h.objective) : null,
			account: "worker",
			sourceUrl: "https://example.test/rates",
		};
	},
	driver(h, observe) {
		const shared = h.authority !== "local" && h.authority !== "drop";
		const sharedPolicy = commonBudget(h.shared, h.objective);
		const profiles = [
			{ fraction: 0.5, allow: h.allowAtHalf ? ["matched"] : [] },
			{ fraction: 1, allow: h.allowAtFull ? ["matched"] : [] },
		];
		const policy = parseCiPolicy(
			JSON.stringify({
				accountId: "worker",
				tenantId: "tenant",
				pool: { label: "hobo", os: "linux", architecture: "x64" },
				providers: providers
					.filter((id) => id !== "undeclared")
					.map((id) => ({
						id,
						kind: "github",
						connectionRef: "github-fleet",
						runsOn: "ubuntu-24.04",
						enabled: id !== "disabled-policy",
					})),
				budget: {
					scope: "ci-account",
					currency: "USD",
					limitMicros: h.desired,
					period: "manual",
					timeZone: "UTC",
				},
				routing: {
					strategy: h.objective,
					noEligibleProvider: "queue",
					unknownAllocation: "zero",
				},
				thresholds: shared ? (h.reverse ? profiles.reverse() : profiles) : [],
				...(shared && { budgetPolicy: sharedPolicy }),
			}),
			oracleProviders,
		);
		let previous: JsonObject | undefined;
		if (!["attach", "local"].includes(h.authority))
			previous = {
				...sharedPolicy,
				budgetId: h.authority === "other budget" ? "other" : "ci",
				tenantId: h.authority === "other tenant" ? "other" : "tenant",
				periodId: h.authority === "rotate" ? "previous" : "period",
				revision: h.authority === "rotate" ? "r0" : "r1",
			};
		const runtime = create(AccountSchema, {
			id: h.authority === "other account" ? "foreign" : "worker",
			budgetMicros: h.runtime,
			...(previous && { budgetPolicy: previous }),
			offers: providers.map((id) => ({
				id,
				provider: id === "wrong-provider" ? "local" : "github",
				providerAccountId: id === "wrong-connection" ? "other" : "github-fleet",
				runsOn: id === "wrong-label" ? "ubuntu-22.04" : "ubuntu-24.04",
				enabled: id !== "disabled-runtime",
				backend: "github-actions",
				sourceUrl: "https://example.test/rates",
			})),
			routingSignalCrossed: {
				'broker:v2:["tenant","ci","period","r1"]:0.5': h.half,
				'broker:v2:["tenant","ci","period","r1"]:1': h.full,
				'broker:v2:["tenant","ci","previous","r0"]:1': true,
			},
		});
		try {
			const result = effectiveCiAccount(runtime, policy);
			observe("account", {
				enabled: result.offers.filter((o) => o.enabled).map((o) => o.id),
				budget: result.budgetMicros,
				objective: result.routingStrategy,
				shared: result.budgetPolicy ?? null,
				account: result.id,
				sourceUrl: result.offers[0]?.sourceUrl,
			});
		} catch (error) {
			observe(
				"account",
				error instanceof Error &&
					/another account|authority cannot/.test(error.message)
					? "refused"
					: "unexpected failure",
			);
		}
	},
	reached(h, _trace, expected) {
		if (expected === "refused") return [];
		if (
			h.authority === "rotate" &&
			!h.half &&
			!h.full &&
			expected.enabled.length === 1
		)
			return ["stale period ignored"];
		return h.half &&
			h.full &&
			!h.allowAtHalf &&
			h.allowAtFull &&
			expected.enabled.length === 1
			? ["higher threshold wins"]
			: [];
	},
	check(_h, trace, expected) {
		return (
			differs("account", eligibilityLaw, trace[0]?.value, expected) ?? pass
		);
	},
	calibrations: [
		{
			name: "pause at lower threshold despite higher allowance",
			law: eligibilityLaw,
			history: { constructed: "higher allow list overrides lower pause" },
			corrupt: (trace) =>
				trace.map((t) => ({
					...t,
					value: { ...(t.value instanceof Object && t.value), enabled: [] },
				})),
		},
	],
});

const queueLaw = "applicable queue deadline budget";
const queueCase = fc.record({
	shared: fc.boolean(),
	ci: fc.option(cap, { nil: null }),
	wildcard: fc.option(cap, { nil: null }),
	noise: cap,
});
oracleProperty({
	id: "ci-queue-constraint-selection",
	owns: ["src/policy.ts#ciQueueBudgetMs"],
	law: {
		statement:
			"Only current CI or wildcard queue-duration constraints measured in milliseconds without a specific target bound the account queue. Zero is an immediate cutoff and all applicable limits must hold.",
		authority:
			"docs/design/shared-budget-policy.md, Extensible constraints; packages/internal/ci/README.md, queue deadlines",
		limits:
			"Selects the applicable duration. Queue deadline pinning and admission are tested separately.",
	},
	histories: {
		arbitrary: queueCase,
		fixedSeeds: [226],
		runs: 50,
		bases: 1,
		states: ["immediate cutoff"],
		constructed: [
			{
				name: "zero wins over longer deadline",
				enters: ["immediate cutoff"],
				build: (h) => ({ ...h, shared: true, ci: 50, wildcard: 0 }),
			},
		],
	},
	model(h) {
		const valid = [h.ci, h.wildcard].filter((v) => v !== null);
		return h.shared && valid.length ? Math.min(...valid) : null;
	},
	driver(h, observe) {
		const constraints: JsonObject[] = [
			{
				workload: "hosting",
				key: "ci.queue.duration",
				unit: "ms",
				maximum: h.noise,
			},
			{ workload: "ci", key: "work.duration", unit: "ms", maximum: h.noise },
			{
				workload: "ci",
				key: "ci.queue.duration",
				unit: "ms",
				target: "a-runner",
				maximum: h.noise,
			},
			{
				workload: "*",
				key: "ci.queue.duration",
				unit: "s",
				target: "seconds",
				maximum: h.noise,
			},
			...(h.ci === null
				? []
				: [
						{
							workload: "ci",
							key: "ci.queue.duration",
							unit: "ms",
							maximum: h.ci,
						},
					]),
			...(h.wildcard === null
				? []
				: [
						{
							workload: "*",
							key: "ci.queue.duration",
							unit: "ms",
							maximum: h.wildcard,
						},
					]),
		];

		if (h.wildcard === null)
			constraints.push({
				workload: "*",
				key: "ci.queue.duration",
				unit: "s",
				maximum: h.noise,
			});
		try {
			const result = ciQueueBudgetMs(
				h.shared ? { budgetPolicy: { ...commonBudget(100), constraints } } : {},
			);
			observe("ms", result ?? null);
		} catch {
			observe("ms", "unexpected failure");
		}
	},
	reached(h, _trace, expected) {
		return h.shared && expected === 0 ? ["immediate cutoff"] : [];
	},
	check(_h, trace, expected) {
		return differs("ms", queueLaw, trace[0]?.value, expected) ?? pass;
	},
	calibrations: [
		{
			name: "discarding a zero cutoff",
			law: queueLaw,
			history: { constructed: "zero wins over longer deadline" },
			corrupt: (trace) => trace.map((t) => ({ ...t, value: null })),
		},
	],
});
