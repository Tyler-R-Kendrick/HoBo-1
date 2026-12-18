import { create } from "@bufbuild/protobuf";
import { FleetCapacitySchema } from "@hobo/fleet-core";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import * as fc from "fast-check";
import {
	runnerOfferCatalog as oracleCatalog,
	runnerFinancialModel,
} from "../../../providers/ci/runner-catalog/src/runner-financial-catalog.js";
import {
	AccountSchema,
	LeaseSchema,
	OfferSchema,
} from "../src/_generated/ci_pb.js";
import { runnerProvidersFromAccount } from "../src/runner-routing/index.js";
import { combinedRunnerVisibility } from "../src/runner-routing/offers.js";

const histories = fc.record({
	isolated: fc.boolean(),
	total: fc.integer({ min: 0, max: 5 }),
	free: fc.integer({ min: 0, max: 7 }),
	healthy: fc.integer({ min: 0, max: 2 }),
	ceiling: fc.integer({ min: 0, max: 5 }),
	held: fc.integer({ min: 0, max: 5 }),
	completed: fc.integer({ min: 0, max: 2 }),
	breaker: fc.boolean(),
	customSource: fc.boolean(),
	observation: fc.constantFrom("2026-10-01T00:00:00Z", "2026-11-02T03:04:05Z"),
	expiry: fc.constantFrom("2026-12-01T00:00:00Z", "2027-01-02T03:04:05Z"),
	allowance: fc.boolean(),
});

const visibility = fc.record({
	basePublic: fc.constantFrom("yes", "no", "opt-in"),
	basePrivate: fc.boolean(),
	variants: fc.array(
		fc.record({
			publicRepositories: fc.constantFrom("yes", "no", "opt-in"),
			privateRepositories: fc.boolean(),
		}),
		{ maxLength: 3 },
	),
});
const visibilityLaw = "shared-runner-visibility";
oracleProperty({
	id: visibilityLaw,
	owns: ["src/runner-routing/offers.ts#combinedRunnerVisibility"],
	law: {
		statement:
			"A shared runner label supports public repositories when any matching class does, and private repositories when the base or any matching class does. An opt-in base stays opt-in unless another class supports public repositories.",
		authority:
			"packages/internal/ci/core/src/runner-routing/offers.ts, provider class aggregation; apps/site/src/pages/ci/fleet-balancing.md, repository eligibility",
		limits: "A base class and up to three matching classes.",
	},
	histories: {
		arbitrary: visibility,
		runs: 50,
		fixedSeeds: [12097],
		states: ["public sibling", "private sibling"],
		constructed: [
			{
				name: "public and private sibling",
				enters: ["public sibling", "private sibling"],
				build: () => ({
					basePublic: "no" as const,
					basePrivate: false,
					variants: [
						{ publicRepositories: "yes" as const, privateRepositories: true },
					],
				}),
			},
		],
	},
	model(h) {
		return {
			publicRepositories: h.variants.some(
				(item) => item.publicRepositories === "yes",
			)
				? "yes"
				: h.basePublic,
			privateRepositories:
				h.basePrivate || h.variants.some((item) => item.privateRepositories),
		};
	},
	reached(h) {
		const states: string[] = [];
		if (
			h.basePublic !== "yes" &&
			h.variants.some((v) => v.publicRepositories === "yes")
		)
			states.push("public sibling");
		if (!h.basePrivate && h.variants.some((v) => v.privateRepositories))
			states.push("private sibling");
		return states;
	},
	driver(h, observe) {
		const model = runnerFinancialModel("github-hosted-private");
		if (!model) throw new Error("missing runner model");
		const base = {
			...model.eligibility,
			publicRepositories: h.basePublic,
			privateRepositories: h.basePrivate,
		};
		observe(
			"visibility",
			combinedRunnerVisibility(
				base,
				h.variants.map((item) => ({ ...model.eligibility, ...item })),
			),
		);
	},
	check: (_h, trace, expected) =>
		differs("visibility", visibilityLaw, trace[0]?.value, expected) ?? pass,
	calibrations: [
		{
			name: "ignore sibling visibility",
			law: visibilityLaw,
			history: { constructed: "public and private sibling" },
			corrupt: (trace) =>
				trace.map((entry) => ({
					...entry,
					value: { publicRepositories: "no", privateRepositories: false },
				})),
		},
	],
});
type History = typeof histories extends fc.Arbitrary<infer H> ? H : never;
const base: History = {
	isolated: true,
	total: 4,
	free: 1,
	healthy: 1,
	ceiling: 2,
	held: 1,
	completed: 1,
	breaker: false,
	customSource: true,
	observation: "2026-10-01T00:00:00Z",
	expiry: "2026-12-01T00:00:00Z",
	allowance: false,
};
const law = "fleet-occupancy-evidence";
oracleProperty({
	id: law,
	owns: [
		"src/runner-routing/offers.ts#runnerProvidersFromAccount",
		"src/runner-routing/offers.ts#hoboFromFleet",
	],
	law: {
		statement:
			"A box uses observed fleet slots, capped by its offer, and is healthy only when the fleet and circuit breaker are healthy. Held payer leases cannot be hidden by an optimistic fleet snapshot; non-box occupancy counts held leases, not completed work. Projected offers retain their binding, label, budget, evidence and available allowance.",
		authority:
			"packages/internal/ci/core/test/runner-routing-offers.test.ts, fleet capacity and payer lease occupancy; apps/site/src/pages/ci/fleet-balancing.md, placement eligibility",
		limits:
			"One connected offer with an exact payer and bounded nonnegative capacity and lease counts.",
	},
	histories: {
		arbitrary: histories,
		runs: 45,
		fixedSeeds: [10173],
		states: [
			"fleet full",
			"fleet unhealthy",
			"lease dominates",
			"external leases",
		],
		constructed: [
			{
				name: "observed fleet usage",
				enters: ["fleet full"],
				build: () => base,
			},
			{
				name: "unhealthy fleet",
				enters: ["fleet unhealthy"],
				build: () => ({ ...base, healthy: 0 }),
			},
			{
				name: "held leases exceed observed usage",
				enters: ["lease dominates"],
				build: () => ({ ...base, held: 5 }),
			},
			{
				name: "external held leases",
				enters: ["external leases"],
				build: () => ({ ...base, isolated: false }),
			},
		],
	},
	model(h) {
		return {
			activeJobs: h.isolated ? Math.max(0, h.total - h.free, h.held) : h.held,
			concurrency: h.isolated ? Math.min(h.ceiling, h.total) : h.ceiling,
			healthy: !h.breaker && (!h.isolated || h.healthy > 0),
			binding: h.isolated ? "inject" : "label",
			label: h.isolated ? "custom-hobo" : "ubuntu-24.04",
			source: h.customSource
				? "https://example.test/terms"
				: h.isolated
					? "https://github.com/Hobo-Labs/HoBo/blob/main/packages/internal/ci/core/RUNNER-QUEUE.md"
					: "https://docs.github.com/en/actions/reference/runners/github-hosted-runners",
			observedAt: h.observation,
			validUntil: h.expiry,
			budget: 123,
			allowance: h.allowance ? "1" : null,
			remaining: h.allowance ? "1" : null,
		};
	},
	reached(h) {
		const states: string[] = [];
		if (h.isolated && h.total - h.free > h.held) states.push("fleet full");
		if (h.isolated && h.healthy === 0) states.push("fleet unhealthy");
		if (h.isolated && h.held > Math.max(0, h.total - h.free))
			states.push("lease dominates");
		if (!h.isolated && h.held > 0) states.push("external leases");
		return states;
	},
	driver(h, observe) {
		const provider = h.isolated ? "hobo-box-worker" : "github";
		const offer = create(OfferSchema, {
			id: "member",
			provider,
			providerAccountId: "payer",
			backend: h.isolated ? "isolated-container" : "gh-actions",
			runsOn: h.isolated ? "hobo-isolated-worker" : "ubuntu-24.04",
			concurrency: h.ceiling,
			sourceUrl: h.customSource ? "https://example.test/terms" : "",
			observedAt: h.observation,
			validUntil: h.expiry,
			budgetMicros: 123,
			freeMinutes: h.allowance ? 1 : 0,
			enabled: true,
			bridgeAcknowledged: true,
		});
		const account = create(AccountSchema, { id: "account", offers: [offer] });
		const leases = [
			...Array(h.held).fill("running"),
			...Array(h.completed).fill("completed"),
		].map((state) =>
			create(LeaseSchema, {
				accountId: "account",
				provider,
				providerAccountId: "payer",
				state,
			}),
		);
		try {
			const member = runnerProvidersFromAccount(account, leases, {
				catalog: oracleCatalog,
				poolLabel: "custom-hobo",
				unhealthyOfferIds: h.breaker ? new Set(["member"]) : new Set(),
				hoboCapacity: create(FleetCapacitySchema, {
					totalSlots: h.total,
					freeSlots: h.free,
					healthy: h.healthy,
				}),
			})[0];
			observe(
				"occupancy",
				member && {
					activeJobs: member.activeJobs,
					concurrency: member.concurrency,
					healthy: member.healthy,
					binding: member.model.binding,
					label: member.model.runsOn,
					source: member.model.evidence.source,
					observedAt: member.model.evidence.observedAt,
					validUntil: member.model.evidence.validUntil,
					budget: member.payerBudgetMicros,
					allowance: member.model.monthlyFreeMinutes ?? null,
					remaining: member.commercial.allowanceRemainingMinutes ?? null,
				},
			);
		} catch (error) {
			observe("occupancy", {
				error: String(error),
			});
		}
	},
	check: (_h, trace, expected) =>
		differs("occupancy", law, trace[0]?.value, expected) ?? pass,
	calibrations: [
		{
			name: "ignore observed fleet load",
			law,
			history: { constructed: "observed fleet usage" },
			corrupt: (trace) =>
				trace.map((entry) => ({
					...entry,
					value: { activeJobs: 1, concurrency: 2, healthy: true },
				})),
		},
	],
});
