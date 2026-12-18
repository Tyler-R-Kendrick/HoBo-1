import type { JsonObject } from "@hobo/core/json";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import example from "../contracts/hosting-budget-fixtures/valid-input.json" with {
	type: "json",
};
import {
	createHostingPlanningPass,
	HostingPlanningError,
} from "../src/planner/hosting-budget.js";

function evidence() {
	const input = structuredClone(example);
	const [payer] = input.providerBudgets;
	const [usage] = input.usages;
	const [credit] = input.entitlements;
	const [quote] = input.quotes;
	const component = quote?.components[0];
	if (!payer || !usage || !credit || !quote || !component)
		throw new Error("Missing financial contract fixture");
	return { input, payer, usage, credit, quote, component };
}
type Evidence = ReturnType<typeof evidence>;
type Change = (e: Evidence) => void;
const invalid = {
	"fractional provider ledger sequence": ({ payer }) => {
		payer.ledgerSeq += 0.5;
	},
	"malformed currency on every ledger": ({ input, credit }) => {
		for (const row of [input.budget, ...input.providerBudgets, credit])
			row.currency = "US";
	},
	"before the payer period starts": ({ payer, input }) => {
		payer.periodStartMs = input.nowMs + 1;
	},
	"past the payer period end": ({ payer, input }) => {
		payer.periodEndMs = input.horizonEndMs - 1;
	},
	"future parent observation": ({ input }) => {
		input.budget.observedAtMs = input.nowMs + 1;
	},
	"payer observation too old by one millisecond": ({ payer, input }) => {
		input.maxObservationAgeMs = 2;
		payer.observedAtMs = input.nowMs - 3;
	},
	"payer observation expires now": ({ payer, input }) => {
		payer.validUntilMs = input.nowMs;
	},
	"invalid credit ceiling on an unused payer": ({ payer }) => {
		payer.capMicros = -1;
	},
	"unnamed budget": ({ input }) => {
		input.budget.budgetId = " ";
	},
	"unnamed tenant": ({ input }) => {
		input.budget.tenantId = " ";
	},
	"unnamed scope": ({ input }) => {
		input.budget.scopeId = " ";
	},
	"unnamed period": ({ input }) => {
		input.budget.periodId = " ";
	},
	"unnamed revision": ({ input }) => {
		input.budget.policyRevision = " ";
	},
	"missing pinned budget": ({ input }) => {
		Reflect.deleteProperty(input, "budget");
	},
	"null pinned budget": ({ input }) => {
		Object.assign(input, { budget: null });
	},
	"fractional clock": ({ input }) => {
		input.nowMs += 0.5;
	},
	"fractional horizon": ({ input }) => {
		input.horizonEndMs += 0.5;
	},
	"infinite observation age": ({ input }) => {
		input.maxObservationAgeMs = Infinity;
	},
	"zero planning horizon": ({ input }) => {
		input.horizonEndMs = input.nowMs;
	},
	"empty payer": ({ payer }) => {
		payer.providerAccountId = "";
	},
	"blank payer": ({ payer }) => {
		payer.providerAccountId = "  ";
	},
	"duplicate payer": ({ input, payer }) => {
		input.providerBudgets.push({ ...payer, budgetId: "another" });
	},
	"foreign payer tenant": ({ payer }) => {
		payer.tenantId = "other";
	},
	"foreign payer currency": ({ payer }) => {
		payer.currency = "EUR";
	},
	"empty resource": ({ usage }) => {
		usage.resourceName = "";
	},
	"blank resource": ({ usage }) => {
		usage.resourceName = " ";
	},
	"empty usage unit": ({ usage }) => {
		usage.unit = "";
	},
	"blank usage unit": ({ usage }) => {
		usage.unit = " ";
	},
	"duplicate resource usage": ({ input, usage }) => {
		input.usages.push({ ...usage, unit: "requests" });
	},
	"negative expected usage": ({ usage }) => {
		usage.expectedQuantity = -1;
	},
	"infinite usage bound": ({ usage }) => {
		usage.boundedQuantity = Infinity;
	},
	"inverted bound": ({ usage }) => {
		usage.boundedQuantity = usage.expectedQuantity - 0.125;
	},
	"empty credit identity": ({ credit }) => {
		credit.id = "";
	},
	"blank credit identity": ({ credit }) => {
		credit.id = " ";
	},
	"empty credit payer": ({ credit }) => {
		credit.providerAccountId = "";
	},
	"blank credit payer": ({ credit }) => {
		credit.providerAccountId = " ";
	},
	"empty credit unit": ({ credit }) => {
		credit.unit = "";
	},
	"blank credit unit": ({ credit }) => {
		credit.unit = " ";
	},
	"duplicate credit across payers": ({ input, credit }) => {
		input.entitlements.push({ ...credit, providerAccountId: "source" });
	},
	"negative native credit": ({ credit }) => {
		credit.unit = "hour";
		credit.remainingQuantity = -0.125;
	},
	"fractional expiry": ({ credit }) => {
		credit.validUntilMs += 0.125;
	},
	"foreign credit currency": ({ credit }) => {
		credit.currency = "EUR";
	},
	"foreign credit period": ({ credit }) => {
		credit.periodId = "period:two";
	},
	"empty cost class": ({ credit }) => {
		credit.costClasses = [""];
	},
	"blank cost class": ({ credit }) => {
		credit.costClasses = [" "];
	},
	"nonstring class with a length": ({ credit }) => {
		Object.assign(credit, { costClasses: [["usage"]] });
	},
	"fractional monetary credit": ({ credit }) => {
		credit.remainingQuantity = 0.125;
	},
	"duplicate quote slot": ({ input, quote }) => {
		input.quotes.push({ ...quote, id: "quote:other" });
	},
	"duplicate quote receipt": ({ input, quote }) => {
		input.quotes.push({ ...quote, definitionId: "other" });
	},
} satisfies Record<string, Change>;
const valid = {
	"omitted credit classes": ({ credit }) => {
		Reflect.deleteProperty(credit, "costClasses");
	},
	"exactly funded period": ({ input }) => {
		input.budget.periodStartMs = input.nowMs;
		input.budget.periodEndMs = input.horizonEndMs;
	},
	"payer observation exactly as old as allowed": ({ input, payer }) => {
		input.maxObservationAgeMs = 2;
		payer.observedAtMs = input.nowMs - 2;
	},
	"equal usage bound": ({ usage }) => {
		usage.boundedQuantity = usage.expectedQuantity;
	},
	"fractional native credit": ({ credit }) => {
		credit.unit = "hour";
		credit.remainingQuantity = 0.125;
	},
	"separate quote receipts and slots": ({ input, quote }) => {
		input.quotes.push({ ...quote, id: "q2", definitionId: "d2" });
	},
	"distinct resource usage": ({ input, usage }) => {
		input.usages.push({ ...usage, resourceName: "web" });
	},
	"distinct credit on the same payer": ({ input, credit }) => {
		input.entitlements.push({ ...credit, id: "second" });
	},
} satisfies Record<string, Change>;
const financialEvidenceChanges = new Map([
	...Object.entries(invalid),
	...Object.entries(valid),
]);
const authorityLaw =
	"funding evidence needs a valid clock, unique financial identities, and conservative quantity bounds";
oracleProperty({
	id: "hosting-input-financial-authority",
	owns: [
		"src/planner/hosting-budget.ts#createHostingPlanningPass",
		"src/planner/hosting-charges.ts#namedFinancialField",
		"src/planner/hosting-budget.ts#validateBudget",
	],
	law: {
		statement:
			"A planning pass refuses incomplete or ambiguous financial evidence with the documented planning error. Native usage and credits may be fractional; money and financial timestamps must be whole, safe integers.",
		authority:
			"docs/design/hosting-budget-transitions.md, Money and periods; packages/cloud/data-models/hosting_planning.proto",
		limits:
			"One contract snapshot, two funded payers, one metered resource, and isolated changes to its authority or receipt identities.",
	},
	histories: [...Object.keys(valid), ...Object.keys(invalid)],
	label: (name) => name,
	model: (name) =>
		Object.hasOwn(valid, name) ? "opened" : "budget.invalid-evidence",
	driver(name, observe) {
		const e = evidence();
		const change = financialEvidenceChanges.get(name);
		if (!change) throw new Error(name);
		change(e);
		try {
			createHostingPlanningPass(e.input);
			observe("authority", "opened");
		} catch (error) {
			observe(
				"authority",
				error instanceof HostingPlanningError
					? error.code
					: "unexpected failure",
			);
		}
	},
	check: (_h, trace, expected) =>
		differs("authority", authorityLaw, trace[0]?.value, expected) ?? pass,
	calibrations: [
		{
			name: "accepts two snapshots for one payer",
			law: authorityLaw,
			history: {
				enumerated:
					Object.keys(valid).length +
					Object.keys(invalid).indexOf("duplicate payer"),
			},
			corrupt: (trace) => trace.map((e) => ({ ...e, value: "opened" })),
		},
	],
});

const policyLaw = "only applicable hosting controls pin the authority window";
const policies = [
	"none",
	"manual",
	"fixed exactly",
	"fixed start too late",
	"fixed end too early",
	"other currency",
	"duplicate scoped policy",
	"wrong tenant",
	"hosting payer",
	"every workload payer",
	"ci-only payer",
	"unscoped work ceiling",
] as const;
function sharedPolicy(
	e: Evidence,
	name: (typeof policies)[number],
): JsonObject {
	const { input, payer } = e;
	const row = {
		key: "provider.cost",
		maximum: 1000,
		target: payer.providerAccountId,
		unit: "USD.micros",
		workload:
			name === "ci-only payer"
				? "ci"
				: name === "every workload payer"
					? "*"
					: "hosting",
	};
	const constraints =
		name === "duplicate scoped policy"
			? [row, { ...row, maximum: 900 }]
			: name.endsWith("payer")
				? [row]
				: [
						{
							key: "work.cost",
							unit: "USD.micros",
							workload: "hosting",
							maximum: 1000,
						},
					];
	return {
		schemaVersion: "hobo.budget-policy/v1",
		tenantId: name === "wrong tenant" ? "other" : input.budget.tenantId,
		budgetId: input.budget.budgetId,
		periodId: input.budget.periodId,
		revision: input.budget.policyRevision,
		workloads: ["ci", "hosting"],
		currency: "USD",
		limitMicros: 1000,
		objective: "min-cost",
		enforcement: "strict",
		constraints,
		...(name.startsWith("fixed")
			? {
					periodKind: "fixed-window",
					periodStartsAtMs:
						input.nowMs + Number(name === "fixed start too late"),
					periodEndsAtMs:
						input.horizonEndMs - Number(name === "fixed end too early"),
				}
			: { periodKind: "manual" }),
	};
}
oracleProperty({
	id: "hosting-input-policy-window",
	owns: ["src/planner/hosting-budget.ts#createHostingPlanningPass"],
	law: {
		statement:
			"The complete planning horizon must be funded by the matching parent policy. Only a hosting or all-workload payer ceiling may shorten a receipt before the first placement.",
		authority:
			"docs/design/shared-budget-policy.md, Measurements and fixed-window budgets; packages/cloud/README.md, Budget-aware hosting placement",
		limits:
			"USD policy, two providers and two workloads, equal and one-millisecond window edges, and conflicting controls on a single payer.",
	},
	histories: [...policies],
	label: (name) => name,
	model(name) {
		if (
			[
				"wrong tenant",
				"fixed start too late",
				"fixed end too early",
				"duplicate scoped policy",
				"other currency",
			].some((x) => x === name)
		)
			return "refused";
		return name === "hosting payer" || name === "every workload payer"
			? 2000
			: 36000000;
	},
	driver(name, observe) {
		const e = evidence();
		e.payer.validUntilMs = 2000;
		if (name === "other currency")
			for (const row of [
				e.input.budget,
				...e.input.providerBudgets,
				...e.input.entitlements,
			])
				row.currency = "EUR";
		try {
			const planner = createHostingPlanningPass(
				name === "none"
					? e.input
					: { ...e.input, budgetPolicy: sharedPolicy(e, name) },
			);
			observe("policy", planner.commitment().validUntilMs);
		} catch (error) {
			if (!(error instanceof HostingPlanningError)) throw error;
			observe("policy", "refused");
		}
	},
	check: (_h, trace, expected) =>
		differs("policy", policyLaw, trace[0]?.value, expected) ?? pass,
	calibrations: [
		{
			name: "pins the unrelated CI-only payer",
			law: policyLaw,
			history: { enumerated: policies.indexOf("ci-only payer") },
			corrupt: (trace) => trace.map((e) => ({ ...e, value: 2000 })),
		},
	],
});

const receiptLaw =
	"the planner pins a canonical private copy of every optional financial receipt";
const receiptHistories = [
	"omitted",
	"explicit empty",
	"supplied",
	"caller mutates after opening",
] as const;
oracleProperty({
	id: "hosting-input-canonical-receipt",
	owns: ["src/planner/hosting-budget.ts#createHostingPlanningPass"],
	law: {
		statement:
			"An absent protobuf collection or scalar gets its wire default. A supplied charge's payer, credit and classes remain in the pinned evidence, isolated from changes to the caller's data.",
		authority:
			"packages/cloud/data-models/hosting_planning.proto; docs/design/hosting-budget-transitions.md, Plan evidence",
		limits:
			"One itemized fee and one credit on the provided golden evidence, covering omission, explicit defaults and post-construction mutation.",
	},
	histories: [...receiptHistories],
	label: (name) => name,
	model(name) {
		return name === "omitted" || name === "explicit empty"
			? { empty: [], credit: "", classes: [], payer: "source", defs: ["a"] }
			: {
					empty: [],
					credit: "promotion",
					classes: ["egress"],
					payer: "source",
					defs: ["a"],
				};
	},
	driver(name, observe) {
		const e = evidence();
		const empty = {
			...e.quote,
			id: "empty",
			definitionId: "empty",
			components: [],
		};
		e.input.quotes.push(empty);
		if (name === "omitted") {
			Reflect.deleteProperty(empty, "components");
			Reflect.deleteProperty(e.component, "entitlementId");
			Reflect.deleteProperty(e.credit, "costClasses");
		} else if (name === "explicit empty") {
			e.credit.costClasses = [];
		} else {
			e.component.entitlementId = "promotion";
			e.credit.costClasses = ["egress"];
		}
		const planner = createHostingPlanningPass(e.input);
		if (name === "caller mutates after opening") {
			e.component.providerAccountId = "changed";
			e.component.entitlementId = "changed";
			e.credit.costClasses.push("changed");
			e.credit.definitionIds.push("changed");
		}
		const pinned = planner.commitment().evidence;
		const charge = pinned.quotes.find((q) => q.id === "quote:a")
			?.components?.[0];
		const credit = pinned.entitlements[0];
		observe("receipt", {
			empty: pinned.quotes.find((q) => q.id === "empty")?.components,
			credit: charge?.entitlementId,
			classes: credit?.costClasses,
			payer: charge?.providerAccountId,
			defs: credit?.definitionIds,
		});
	},
	check: (_h, trace, expected) =>
		differs("receipt", receiptLaw, trace[0]?.value, expected) ?? pass,
	calibrations: [
		{
			name: "omit the explicit empty collection",
			law: receiptLaw,
			history: { enumerated: 0 },
			corrupt: (trace) =>
				trace.map((e) => ({
					...e,
					value: { ...Object(e.value), empty: null },
				})),
		},
	],
});
