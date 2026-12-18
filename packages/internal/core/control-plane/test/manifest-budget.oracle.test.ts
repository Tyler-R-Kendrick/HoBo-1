import { readFileSync } from "node:fs";
import { fromJsonString } from "@bufbuild/protobuf";
import { ManifestParseError, parseManifest } from "@hobo/bindles";
import { BudgetPolicyError } from "@hobo/core";
import type { JsonObject } from "@hobo/core/json";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import { HostingPlanningInputSchema } from "../src/_generated/hosting_planning_pb.js";
import {
	createHostingPlanningPass,
	HostingPlanningError,
	manifestHostingPolicy,
} from "../src/planner/hosting-budget.js";

const policy = {
	schemaVersion: "hobo.budget-policy/v1",
	tenantId: "tenant",
	budgetId: "hosting",
	periodId: "prod",
	revision: "r1",
	workloads: ["hosting"],
	currency: "USD",
	limitMicros: 100,
	objective: "min-cost",
	enforcement: "strict",
	periodKind: "manual",
	constraints: [],
};
const unscoped = { budget: { hardLimitUsd: 1, period: "monthly" } };
const law =
	"one scoped funding declaration, with independent spend and profile ceilings";
type Case = {
	name: string;
	authored?: JsonObject;
	resource?: JsonObject;
	nested?: JsonObject;
	scoped?: number;
	cap?: number;
	spend?: number;
	invalid?: boolean;
	required?: boolean;
	array?: boolean;
};
const histories: Case[] = [
	{ name: "no financial terms" },
	{ name: "unrelated metadata", authored: { boundaryContracts: ["effect"] } },
	{
		name: "one scoped cap",
		authored: { budgetPolicy: policy },
		scoped: 100,
		cap: 100,
	},
	{
		name: "explicit zero",
		authored: { budgetPolicy: { ...policy, limitMicros: 0 } },
		scoped: 0,
		cap: 0,
	},
	{
		name: "a lower profile cap",
		authored: {
			budgetPolicy: policy,
			costAvailabilityProfile: { budgetUsd: 0.00005 },
		},
		scoped: 100,
		cap: 50,
	},
	{
		name: "a lower scoped cap",
		authored: {
			budgetPolicy: policy,
			costAvailabilityProfile: { budgetUsd: 0.0002 },
		},
		scoped: 100,
		cap: 100,
	},
	{
		name: "a resource spend cap",
		resource: { spendCapUsd: 0.000009 },
		spend: 9,
	},
	{ name: "unscoped input", authored: unscoped, invalid: true },
	{
		name: "mixed input",
		authored: { ...unscoped, budgetPolicy: policy },
		invalid: true,
	},
	{
		name: "per-resource input",
		resource: { budgetPolicy: policy },
		invalid: true,
	},
	{
		name: "embedded scoped input",
		nested: { budgetPolicy: policy },
		invalid: true,
	},
	{ name: "embedded unscoped input", nested: unscoped, invalid: true },
	{
		name: "partial scope",
		authored: { budgetPolicy: { limitMicros: 100 } },
		invalid: true,
	},
	{
		name: "fractional profile micro",
		authored: { costAvailabilityProfile: { budgetUsd: 0.0000001 } },
		invalid: true,
	},
	{
		name: "a profile requires evidence without a ceiling",
		authored: { costAvailabilityProfile: {} },
		required: true,
	},
	{
		name: "independent profile",
		authored: { costAvailabilityProfile: { budgetUsd: 0.0001 } },
		cap: 100,
	},
	{
		name: "lower of resource and account spend caps",
		authored: { spendCapUsd: 0.00001 },
		resource: { spendCapUsd: 0.00002 },
		spend: 10,
	},
	{
		name: "tighter resource cap",
		authored: { spendCapUsd: 0.00002 },
		resource: { spendCapUsd: 0.00001 },
		spend: 10,
	},
	{
		name: "invalid profile",
		authored: { costAvailabilityProfile: null },
		invalid: true,
	},
	{ name: "string amount", authored: { spendCapUsd: "0.01" }, invalid: true },
	{ name: "negative amount", authored: { spendCapUsd: -1 }, invalid: true },
	{
		name: "non-integral spend micros",
		authored: { spendCapUsd: 0.0000015 },
		invalid: true,
	},
	{
		name: "unsafe amount",
		authored: { spendCapUsd: Number.MAX_SAFE_INTEGER },
		invalid: true,
	},
	{
		name: "list of nested spending controls",
		nested: { spendCapUsd: 0.000008 },
		array: true,
		spend: 8,
	},
	{
		name: "metadata inside an unrelated policy is inert",
		authored: { notes: { policy: { spendCapUsd: 1 } } },
	},
	{
		name: "zero profile ceiling",
		authored: { costAvailabilityProfile: { budgetUsd: 0 } },
		cap: 0,
	},
	{ name: "zero action ceiling", authored: { spendCapUsd: 0 }, spend: 0 },
	{ name: "whole dollars", authored: { spendCapUsd: 2 }, spend: 2_000_000 },
	{
		name: "large exponential input",
		authored: { spendCapUsd: 1e21 },
		invalid: true,
	},
];
oracleProperty({
	id: "hosting-manifest-budget",
	owns: [
		"src/planner/hosting-budget.ts#manifestHostingPolicy",
		"src/planner/hosting-budget.ts#inspect",
		"src/planner/hosting-budget.ts#usd",
		"src/planner/hosting-budget.ts#readBudgetPolicy",
	],
	law: {
		statement:
			"Only manifest.policy.budgetPolicy declares a scoped hosting ceiling. A profile can lower it, and a per-action spend cap remains independently binding. Unsupported or misplaced financial declarations refuse planning.",
		authority:
			"docs/design/shared-budget-policy.md, Authored language; packages/cloud/README.md, shared hosting financial policy",
		limits:
			"Manifest collection through the hosting planner's authored-policy boundary. Provider evidence, settlement and price arithmetic use separate laws.",
	},
	histories,
	label: ({ name }) => name,
	model: ({ scoped, cap, spend, invalid, required }) =>
		invalid
			? "refused"
			: {
					required: required ?? (cap !== undefined || spend !== undefined),
					scope: scoped ?? null,
					cap: cap ?? null,
					spend: spend ?? null,
				},
	driver({ authored, resource, nested, array }, observe) {
		try {
			const app = {
				type: "component.v1",
				image: "oci://app",
				runtime: "wasm",
				...(resource && { policy: resource }),
				...(nested && {
					annotations: {
						deployment: array ? [{ policy: nested }] : { policy: nested },
					},
				}),
			};
			const manifest = parseManifest({
				schema: "hobo.manifest/v1",
				componentHost: { kind: "wasm", version: "1" },
				resources: { app },
				...(authored && { policy: authored }),
			});
			const value = manifestHostingPolicy(manifest);
			observe("terms", {
				required: value.required,
				scope: value.budgetPolicy?.limitMicros ?? null,
				cap: value.hardLimitMicros ?? null,
				spend: value.spendCapMicros ?? null,
			});
		} catch (error) {
			observe(
				"terms",
				error instanceof ManifestParseError ||
					error instanceof HostingPlanningError
					? "refused"
					: "unexpected failure",
			);
		}
	},
	check(_history, trace, expected) {
		return differs("terms", law, trace[0]?.value, expected) ?? pass;
	},
	calibrations: [
		{
			name: "accepted a budget found inside deployment annotations",
			law,
			history: { enumerated: 10 },
			corrupt: (trace) =>
				trace.map((entry) => ({
					...entry,
					value: { required: true, scope: 100, cap: 100, spend: null },
				})),
		},
	],
});

const fundingRecord = fromJsonString(
	HostingPlanningInputSchema,
	readFileSync(
		new URL(
			"../contracts/hosting-budget-fixtures/valid-input.json",
			import.meta.url,
		),
		"utf8",
	),
);
const fundingLaw =
	"only a complete scoped funding policy and exactly representable liability can enter the planner";
const pinnedPolicy = {
	...policy,
	periodId: "period:one",
	limitMicros: Number.MAX_SAFE_INTEGER,
};
type FundingCase = {
	name: string;
	policy: JsonObject;
	settled: number;
	committed: number;
	expected: string;
	cause?: string;
};
const fundingCases: FundingCase[] = [
	{
		name: "a pinned scope",
		policy: pinnedPolicy,
		settled: 0,
		committed: 0,
		expected: "admitted",
	},
	{
		name: "an incomplete pinned scope",
		policy: { limitMicros: 100 },
		settled: 0,
		committed: 0,
		expected:
			"invalid shared budget policy: Error: unsupported budget policy schema",
		cause: "budget.policy.invalid",
	},
	{
		name: "the greatest exact combined liability",
		policy: pinnedPolicy,
		settled: Number.MAX_SAFE_INTEGER - 1,
		committed: 1,
		expected: "admitted",
	},
	{
		name: "combined liability overflowing one micro",
		policy: pinnedPolicy,
		settled: Number.MAX_SAFE_INTEGER,
		committed: 1,
		expected: "quoted cost overflows integer micro-units",
	},
];
oracleProperty({
	id: "hosting-pinned-policy-input",
	owns: [
		"src/planner/hosting-budget.ts#readBudgetPolicy",
		"src/planner/hosting-budget.ts#checkedMicros",
	],
	law: {
		statement:
			"Validating a pinned budget accepts a complete scoped policy and a liability sum from zero through the maximum safe integer. It reports invalid policy or overflowing liability before placement.",
		authority:
			"docs/design/shared-budget-policy.md, authored language and hard budget ceiling",
		limits:
			"Validates pinned planning inputs. Placement, charging and settlement have independent observations.",
	},
	histories: fundingCases,
	label: ({ name }) => name,
	model: ({ expected, cause }) => ({ status: expected, cause: cause ?? null }),
	driver({ policy: budgetPolicy, settled, committed }, observe) {
		if (!fundingRecord.budget) throw new Error("missing fixture budget");
		try {
			createHostingPlanningPass({
				...fundingRecord,
				budgetPolicy,
				budget: {
					...fundingRecord.budget,
					capMicros: Number.MAX_SAFE_INTEGER,
					settledMicros: settled,
					committedMicros: committed,
				},
			});
			observe("funding", { status: "admitted", cause: null });
		} catch (error) {
			observe("funding", {
				status:
					error instanceof HostingPlanningError
						? error.message
						: "unexpected failure",
				cause:
					error instanceof HostingPlanningError &&
					error.cause instanceof BudgetPolicyError
						? error.cause.code
						: null,
			});
		}
	},
	check(_history, trace, expected) {
		return differs("funding", fundingLaw, trace[0]?.value, expected) ?? pass;
	},
	calibrations: [
		{
			name: "admitted a partial funding record",
			law: fundingLaw,
			history: { enumerated: 1 },
			corrupt: (trace) =>
				trace.map((entry) => ({
					...entry,
					value: { status: "admitted", cause: null },
				})),
		},
	],
});
