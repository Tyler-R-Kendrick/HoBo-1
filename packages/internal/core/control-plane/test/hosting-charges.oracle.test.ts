import { create } from "@bufbuild/protobuf";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import * as fc from "fast-check";
import {
	HostingBudgetSnapshotSchema,
	HostingPriceQuoteSchema,
} from "../src/_generated/hosting_planning_pb.js";
import { createHostingPlanningPass } from "../src/planner/hosting-budget.js";

const law = "Itemized hosting liability";
const scenario = fc.record({
	declaration: fc.constantFrom(
		"itemized",
		"fixedTotal",
		"transitionTotal",
		"unknownQuoteField",
		"unknownWireField",
		"unknownItemField",
		"unknownItemWireField",
		"numericId",
		"numericClass",
		"fractionalBound",
	),
	expected: fc.integer({ min: -1, max: 10 }),
	bound: fc.integer({ min: -1, max: 10 }),
	cap: fc.integer({ min: 0, max: 10 }),
	payer: fc.constantFrom("primary", "source", ""),
	className: fc.constantFrom("fixed", "cleanup", "", "\t"),
	id: fc.constantFrom("fee", "", "  "),
	ceiling: fc.boolean(),
	duplicate: fc.boolean(),
	fractional: fc.boolean(),
});
const valid = {
	declaration: "itemized",
	expected: 3,
	bound: 5,
	cap: 5,
	payer: "source",
	className: "fixed",
	id: "fee",
	ceiling: true,
	duplicate: false,
	fractional: false,
};
const definition = {
	id: "target",
	providerId: "target",
	specificity: 1,
	priority: 0,
	port: "compute",
	features: [],
	regions: [],
	cost: { sku: "compute", marginalPrice: "0", unit: "request" },
	satisfies: () => ({ kind: "full" as const }),
};

oracleProperty({
	id: "hosting-itemized-charges",
	owns: [
		"src/planner/hosting-charges.ts#hostingChargeProblem",
		"src/planner/hosting-charges.ts#hasUnknownField",
		"src/planner/hosting-charges.ts#namedFinancialField",
	],
	law: {
		statement:
			"For every fixed or transition fee, a quote with incomplete payer or amount evidence is refused; every valid funded item is charged once to its named provider account.",
		authority:
			"docs/design/hosting-budget-transitions.md, Each non-usage charge identifies its payer account, cost class, expected amount and bound.",
		limits:
			"The primary usage rate is zero here. Unit conversion, provider credentials, settlement and entitlement eligibility have separate contracts.",
	},
	histories: {
		arbitrary: scenario,
		fixedSeeds: [1217],
		runs: 80,
		bases: 1,
		states: ["account ceiling exactly funds a component"],
		constructed: [
			{
				name: "source fixed fee exactly funded",
				enters: ["account ceiling exactly funds a component"],
				build: () => valid,
			},
			{
				name: "aggregate fee without payer ceiling",
				enters: [],
				build: () => ({ ...valid, declaration: "fixedTotal", ceiling: false }),
			},
			{
				name: "aggregate transition fee with items",
				enters: [],
				build: () => ({ ...valid, declaration: "transitionTotal" }),
			},
			{
				name: "unknown cost declaration",
				enters: [],
				build: () => ({ ...valid, declaration: "unknownQuoteField" }),
			},
			{
				name: "unknown protobuf field",
				enters: [],
				build: () => ({ ...valid, declaration: "unknownWireField" }),
			},
			...(
				[
					[
						"unsupported nested item field",
						{ declaration: "unknownItemField" },
					],
					[
						"unsupported nested wire field",
						{ declaration: "unknownItemWireField" },
					],
					["empty item ID", { id: "" }],
					["blank item ID", { id: "  " }],
					["blank item cost class", { className: "\t" }],
					["numeric item ID", { declaration: "numericId" }],
					["numeric cost class", { declaration: "numericClass" }],
					["fractional bound", { declaration: "fractionalBound" }],
					["duplicate IDs", { duplicate: true, cap: 10 }],
					["unnamed cost class", { className: "" }],
					["unknown account", { payer: "" }],
					["missing provider ceiling", { ceiling: false }],
					["missing headroom", { cap: 4 }],
					["negative expected cost", { expected: -1 }],
					["negative bound", { bound: -1 }],
					["unfunded expected cost", { expected: 6 }],
					["fractional cost", { fractional: true }],
					["free charge", { expected: 0, bound: 0, cap: 0 }],
					["equal costs", { expected: 5 }],
				] as const
			).map(([name, changes]) => ({
				name,
				enters: [],
				build: () => ({ ...valid, ...changes }),
			})),
		],
	},
	model(h) {
		if (
			h.declaration !== "itemized" ||
			!h.ceiling ||
			!h.payer ||
			!h.className.trim() ||
			!h.id.trim() ||
			h.duplicate ||
			h.fractional ||
			h.expected < 0 ||
			h.expected > h.bound ||
			h.bound > h.cap
		)
			return null;
		return { payer: h.payer, expected: h.expected, reserved: h.bound };
	},
	driver(h, observe) {
		const budget = create(HostingBudgetSnapshotSchema, {
			budgetId: "hosting",
			tenantId: "tenant",
			scopeId: "camp",
			periodId: "P",
			policyRevision: "r",
			periodEndMs: 1000,
			capMicros: 100,
			currency: "USD",
			observedAtMs: 10,
			validUntilMs: 1000,
		});
		const component = {
			id: h.id,
			costClass: h.className,
			providerAccountId: h.payer,
			expectedMicros: h.expected + (h.fractional ? 0.5 : 0),
			boundedMicros: h.bound + (h.declaration === "fractionalBound" ? 0.5 : 0),
			entitlementId: "",
		};
		const quote = create(HostingPriceQuoteSchema, {
			id: "quote",
			resourceName: "app",
			definitionId: "target",
			providerId: "target",
			providerAccountId: "primary",
			billingUnit: "request",
			currency: "USD",
			source: "quote",
			observedAtMs: 10,
			validUntilMs: 1000,
			liabilityEndsAtMs: 100,
			components:
				h.declaration === "fixedTotal"
					? []
					: h.duplicate
						? [component, component]
						: [component],
		});
		if (h.declaration === "unknownItemField")
			Object.assign(quote.components[0], { sourceFeeMicros: 8 });
		if (h.declaration === "unknownItemWireField")
			Object.assign(quote.components[0], {
				$unknown: [{ no: 49, wireType: 0, data: new Uint8Array([8]) }],
			});
		if (h.declaration === "numericId")
			Object.assign(quote.components[0], { id: 7 });
		if (h.declaration === "numericClass")
			Object.assign(quote.components[0], { costClass: 7 });
		if (h.declaration === "fixedTotal")
			Object.assign(quote, { fixedCostMicros: h.expected });
		if (h.declaration === "transitionTotal")
			Object.assign(quote, { transitionCostMicros: h.expected });
		if (h.declaration === "unknownQuoteField")
			Object.assign(quote, { additionalChargeMicros: 5 });
		if (h.declaration === "unknownWireField")
			Object.assign(quote, {
				$unknown: [{ no: 17, wireType: 0, data: new Uint8Array([5]) }],
			});
		const providerBudgets = h.ceiling
			? ["primary", "source"].map((providerAccountId) => ({
					...budget,
					providerAccountId,
					capMicros: h.cap,
				}))
			: [];
		const plan = createHostingPlanningPass({
			nowMs: 10,
			horizonEndMs: 100,
			maxObservationAgeMs: 10,
			budget,
			providerBudgets,
			entitlements: [],
			quotes: [quote],
			usages: [
				{
					resourceName: "app",
					unit: "request",
					expectedQuantity: 0,
					boundedQuantity: 0,
				},
			],
		});
		try {
			const offered = plan.evaluate("app", definition);
			if (!offered.ok) {
				observe("charged", null);
				return;
			}
			const result = plan.commit("app", definition);
			const paid = result.providerCharges.find(
				(entry) => entry.providerAccountId === h.payer,
			);
			observe("charged", {
				payer: paid?.providerAccountId,
				expected: paid?.expectedMicros,
				reserved: paid?.reservedMicros,
			});
		} catch (error) {
			observe("charged", error instanceof Error ? error.name : String(error));
		}
	},
	reached(h) {
		return h.ceiling && h.declaration === "itemized" && h.bound === h.cap
			? ["account ceiling exactly funds a component"]
			: [];
	},
	check(_h, trace, expected) {
		return differs("charged", law, trace[0]?.value, expected) ?? pass;
	},
	calibrations: [
		{
			name: "drop a funded source charge",
			law,
			history: { constructed: "source fixed fee exactly funded" },
			corrupt: (trace) => trace.map((row) => ({ ...row, value: null })),
		},
	],
});
