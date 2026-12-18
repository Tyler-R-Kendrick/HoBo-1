import { differs, oracleProperty, pass } from "@tanstack/oracles";
import * as fc from "fast-check";
import example from "../contracts/hosting-budget-fixtures/valid-input.json" with {
	type: "json",
};
import {
	createHostingPlanningPass,
	type HostingEntitlementClaim,
	HostingPlanningError,
	type HostingPlanningInput,
} from "../src/planner/hosting-budget.js";
import type { ResourceDefinition } from "../src/registry/catalog.js";

function fixtureEntry<T>(items: readonly T[], index: number = 0): T {
	const entry = items[index];
	if (entry === undefined)
		throw new Error(`Missing fixture entry at index ${index}`);
	return entry;
}

const definition: ResourceDefinition = {
	id: "vm",
	providerId: "host",
	port: "compute",
	features: [],
	regions: [],
	specificity: 1,
	priority: 0,
	cost: { sku: "vm", marginalPrice: "1", unit: "hour" },
	satisfies: () => ({ kind: "full" }),
};
const now = example.nowMs,
	horizon = example.horizonEndMs,
	end = horizon + 100;
const durations = {
	request: 1,
	second: 1_000,
	minute: 60_000,
	hour: 3_600_000,
	day: 86_400_000,
	month: 28 * 86_400_000,
};
type Unit = keyof typeof durations;
const units = ["request", "second", "minute", "hour", "day", "month"] as const;
const credits = ["none", "units", "money"] as const;
type Price = {
	unit: Unit;
	credit: (typeof credits)[number];
	rate: number;
	expectedTicks: number;
	extraTicks: number;
	minimumTicks: number;
	round: boolean;
	allowance: number;
	sourceAllowance: number;
};
const base: Price = {
	unit: "request",
	credit: "money",
	rate: 7,
	expectedTicks: 3,
	extraTicks: 4,
	minimumTicks: 0,
	round: false,
	allowance: 20,
	sourceAllowance: 2,
};
const arbitrary = fc.record({
	unit: fc.constantFrom(...units),
	credit: fc.constantFrom(...credits),
	rate: fc.integer({ min: 0, max: 40 }),
	expectedTicks: fc.integer({ min: 0, max: 16 }),
	extraTicks: fc.integer({ min: 0, max: 12 }),
	minimumTicks: fc.integer({ min: 0, max: 20 }),
	round: fc.boolean(),
	allowance: fc.integer({ min: 0, max: 60 }),
	sourceAllowance: fc.integer({ min: 0, max: 7 }),
});
function prices(h: Price) {
	const quote = {
		...fixtureEntry(example.quotes),
		resourceName: "app",
		id: "vm-price",
		definitionId: "vm",
		providerId: "host",
		providerAccountId: "hosting",
		source: "contract:vm",
		observedAtMs: now,
		validUntilMs: end,
		liabilityEndsAtMs: end,
		billingUnit: h.unit,
		billingPeriodMs: h.unit === "month" ? durations.month : 0,
		minimumQuantity: h.minimumTicks / 4,
		roundUpQuantity: h.round,
		rateMicros: h.rate,
		entitlementId: h.credit === "none" ? "" : "destination",
		components: [
			{
				id: "close",
				costClass: "cleanup",
				providerAccountId: "hosting",
				expectedMicros: 9,
				boundedMicros: 13,
				entitlementId: h.credit === "money" ? "destination" : "",
			},
			{
				id: "egress",
				costClass: "egress",
				providerAccountId: "archive",
				expectedMicros: 2,
				boundedMicros: 5,
				entitlementId: "origin",
			},
		],
	};
	const entitlement = (
		id: string,
		payer: string,
		unit: string,
		amount: number,
		costClasses: string[],
	) => ({
		id,
		providerAccountId: payer,
		periodId: example.budget.periodId,
		definitionIds: ["vm"],
		costClasses,
		currency: "USD",
		unit,
		remainingQuantity: amount,
		validUntilMs: end,
	});
	return {
		...example,
		budget: { ...example.budget, capMicros: 10_000 },
		quotes: [quote],
		usages: [
			{
				resourceName: "app",
				unit: h.unit === "request" ? "request" : "time-ms",
				expectedQuantity: (h.expectedTicks * durations[h.unit]) / 4,
				boundedQuantity:
					((h.expectedTicks + h.extraTicks) * durations[h.unit]) / 4,
			},
		],
		entitlements: [
			entitlement(
				"destination",
				"hosting",
				h.credit === "money" ? "micros" : h.unit,
				h.credit === "money" ? h.allowance : h.allowance / 4,
				["usage", "cleanup"],
			),
			entitlement("origin", "archive", "micros", h.sourceAllowance, ["egress"]),
		],
		providerBudgets: ["hosting", "archive"].map((providerAccountId) => ({
			...example.budget,
			providerAccountId,
			capMicros: 10_000,
		})),
	} satisfies HostingPlanningInput;
}
function expected(h: Price) {
	const ticks = (n: number) => {
		const floor = Math.max(n, h.minimumTicks);
		return h.round ? 4 * Math.ceil(floor / 4) : floor;
	};
	const charge = (n: number) => Math.ceil((n * h.rate) / 4);
	const estimate = ticks(h.expectedTicks),
		maximum = ticks(h.expectedTicks + h.extraTicks);
	const unitCredit = h.credit === "units" ? Math.min(h.allowance, maximum) : 0;
	const moneyCredit =
		h.credit === "money" ? Math.min(h.allowance, charge(maximum)) : 0;
	const usageExpected = Math.max(
		0,
		charge(Math.max(0, estimate - unitCredit)) - moneyCredit,
	);
	const usageMaximum = charge(maximum - unitCredit) - moneyCredit;
	const cleanup =
		h.credit === "money" ? Math.min(13, h.allowance - moneyCredit) : 0;
	const egress = Math.min(5, h.sourceAllowance);
	const primaryExpected = usageExpected + Math.max(0, 9 - cleanup),
		primaryMaximum = usageMaximum + 13 - cleanup;
	const sourceExpected = Math.max(0, 2 - egress),
		sourceMaximum = 5 - egress;
	const claims: HostingEntitlementClaim[] = [];
	const primary = h.credit === "money" ? moneyCredit : unitCredit / 4;
	if (primary)
		claims.push({
			entitlementId: "destination",
			unit: h.credit === "money" ? "micros" : h.unit,
			costClass: "usage",
			quantity: primary,
		});
	if (cleanup)
		claims.push({
			entitlementId: "destination",
			unit: "micros",
			costClass: "cleanup",
			quantity: cleanup,
		});
	if (egress)
		claims.push({
			entitlementId: "origin",
			unit: "micros",
			costClass: "egress",
			quantity: egress,
		});
	return {
		resourceName: "app",
		definitionId: "vm",
		quoteId: "vm-price",
		providerAccountId: "hosting",
		entitlementId: h.credit === "none" ? "" : "destination",
		expectedMicros: primaryExpected + sourceExpected,
		reservedMicros: primaryMaximum + sourceMaximum,
		reservedEntitlementQuantity: primary,
		providerCharges: [
			{
				providerAccountId: "archive",
				expectedMicros: sourceExpected,
				reservedMicros: sourceMaximum,
			},
			{
				providerAccountId: "hosting",
				expectedMicros: primaryExpected,
				reservedMicros: primaryMaximum,
			},
		],
		entitlementClaims: claims,
	};
}
const costLaw =
	"expected and reserved bills balance to the correct payers after eligible credits";
oracleProperty({
	id: "hosting-candidate-bill",
	owns: [
		"src/planner/hosting-budget.ts#evaluate",
		"src/planner/hosting-budget.ts#useEntitlement",
		"src/planner/hosting-budget.ts#charge",
		"src/planner/hosting-budget.ts#fraction",
		"src/planner/hosting-budget.ts#subtract",
		"src/planner/hosting-budget.ts#lessThan",
		"src/planner/hosting-budget.ts#minimum",
		"src/planner/hosting-budget.ts#positive",
		"src/planner/hosting-budget.ts#ceil",
		"src/planner/hosting-budget.ts#checkedMicros",
		"src/planner/hosting-budget.ts#multiplyRate",
		"src/planner/hosting-budget.ts#sumMoney",
		"src/planner/hosting-budget.ts#claimQuantity",
	],
	law: {
		statement:
			"The expected bill ranks candidates and the maximum bill funds them. Minimums and rounding apply in the quote's billing units before credits. Each credit is claimed once and each charge remains with its payer.",
		authority:
			"docs/design/hosting-budget-transitions.md, Money and periods; packages/cloud/data-models/hosting_planning.proto, HostingPriceQuote and HostingEntitlement",
		limits:
			"Two candidates share two account ceilings, a destination cleanup obligation and source egress. Generated units are quarter requests or exact quarter billing periods.",
	},
	histories: {
		arbitrary,
		runs: 50,
		bases: 1,
		fixedSeeds: [81722],
		states: ["paid", "usage allowance", "shared monetary credit"],
		constructed: [
			{
				name: "cash only",
				enters: ["paid"],
				build: () => ({ ...base, credit: "none" as const }),
			},
			{
				name: "partial native units",
				enters: ["usage allowance"],
				build: () => ({
					...base,
					credit: "units" as const,
					allowance: 2,
					minimumTicks: 1,
				}),
			},
			{
				name: "monetary credit funds usage and most cleanup",
				enters: ["shared monetary credit"],
				build: () => base,
			},
			{
				name: "billing minimum and whole month",
				enters: ["usage allowance"],
				build: () => ({
					...base,
					unit: "month" as const,
					credit: "units" as const,
					allowance: 3,
					minimumTicks: 9,
					round: true,
				}),
			},
		],
	},
	model(h) {
		const first = expected(h);
		const spent = (id: string) =>
			first.entitlementClaims
				.filter((c) => c.entitlementId === id)
				.reduce((total, c) => total + c.quantity, 0);
		const second = expected({
			...h,
			allowance:
				h.allowance - spent("destination") * (h.credit === "units" ? 4 : 1),
			sourceAllowance: h.sourceAllowance - spent("origin"),
		});
		return [first, { ...second, resourceName: "peer", quoteId: "peer-price" }];
	},
	driver(h, observe) {
		const input = prices(h);
		input.quotes.push({
			...fixtureEntry(input.quotes),
			resourceName: "peer",
			id: "peer-price",
		});
		input.usages.push({ ...fixtureEntry(input.usages), resourceName: "peer" });
		const p = createHostingPlanningPass(input);
		for (const resource of ["app", "peer"]) {
			try {
				const proposal = p.evaluate(resource, definition);
				observe(resource, proposal.ok ? proposal.allocation : proposal.reason);
				observe(resource, p.commit(resource, definition));
			} catch (error) {
				observe(resource, String(error));
				return;
			}
		}
	},
	reached: (h) => [
		h.credit === "none"
			? "paid"
			: h.credit === "units"
				? "usage allowance"
				: "shared monetary credit",
	],
	check: (_, trace, model) => {
		for (const row of trace) {
			const gap = differs(
				"candidate",
				costLaw,
				row.value,
				model[row.checkpoint === "app" ? 0 : 1],
			);
			if (gap) return gap;
		}
		return pass;
	},
	calibrations: [
		{
			name: "omit the origin bill",
			law: costLaw,
			history: { constructed: "cash only" },
			corrupt: (t) =>
				t.map((e) => ({
					...e,
					value: { ...Object(e.value), providerCharges: [] },
				})),
		},
	],
});

type Input = ReturnType<typeof prices>;
type Edit = (i: Input, catalogEntry: ResourceDefinition) => void;
const catalogError = new Error("catalog provider unavailable");
function quote(fields: Partial<Input["quotes"][number]>): Edit {
	return (i) => Object.assign(fixtureEntry(i.quotes), fields);
}
function credit(
	fields: Partial<Input["entitlements"][number]>,
	index = 0,
): Edit {
	return (i) => Object.assign(fixtureEntry(i.entitlements, index), fields);
}
function usage(fields: Partial<Input["usages"][number]>): Edit {
	return (i) => Object.assign(fixtureEntry(i.usages), fields);
}
function change(fields: Partial<HostingPlanningInput>): Edit {
	return (i) => Object.assign(i, fields);
}
function sharedWindow(through: number): Edit {
	return (i) =>
		Object.assign(i, {
			budgetPolicy: {
				schemaVersion: "hobo.budget-policy/v1",
				tenantId: i.budget.tenantId,
				budgetId: i.budget.budgetId,
				periodId: i.budget.periodId,
				revision: i.budget.policyRevision,
				workloads: ["hosting"],
				currency: "USD",
				limitMicros: i.budget.capMicros,
				objective: "min-cost",
				enforcement: "strict",
				periodKind: "fixed-window",
				periodStartsAtMs: 0,
				periodEndsAtMs: through,
				constraints: [],
			},
		});
}
const fundedPeriod = example.budget.periodEndMs;
const cash = quote({ entitlementId: "", components: [] });
const headroom = expected(base);
const payerCap = fixtureEntry(headroom.providerCharges, 1).reservedMicros;
const boundaries: [string, boolean | string, ...Edit[]][] = [
	["all quoted and capped", true],
	["missing quote", false, change({ quotes: [] })],
	["missing usage", false, change({ usages: [] })],
	["empty quote identity", false, quote({ id: "" })],
	["blank quote source", false, quote({ source: " \t" })],
	["blank quote identity", false, quote({ id: " " })],
	[
		"empty payer on cash quote",
		false,
		cash,
		quote({ providerAccountId: "" }),
		change({ providerBudgets: [] }),
	],
	[
		"unnamed payer on cash quote",
		false,
		cash,
		quote({ providerAccountId: "  " }),
		change({ providerBudgets: [] }),
	],
	["foreign quote provider", false, quote({ providerId: "other" })],
	["foreign currency", false, quote({ currency: "EUR" })],
	[
		"unpriced surcharge",
		false,
		(i) => Object.assign(fixtureEntry(i.quotes), { startupFee: 42 }),
	],
	[
		"failed provider catalog lookup",
		String(catalogError),
		(_, entry) =>
			Object.defineProperty(entry, "providerId", {
				get() {
					throw catalogError;
				},
			}),
	],
	["future quote", false, quote({ observedAtMs: now + 1 })],
	[
		"old quote",
		false,
		change({ maxObservationAgeMs: 1 }),
		quote({ observedAtMs: now - 2 }),
	],
	[
		"exact quote age",
		true,
		change({ maxObservationAgeMs: 1 }),
		quote({ observedAtMs: now - 1 }),
	],
	["quote expires before horizon", false, quote({ validUntilMs: horizon - 1 })],
	["quote held through horizon", true, quote({ validUntilMs: horizon })],
	[
		"liability excludes horizon",
		false,
		quote({ liabilityEndsAtMs: horizon - 1 }),
	],
	["liability matches horizon", true, quote({ liabilityEndsAtMs: horizon })],
	[
		"liability exceeds funded period",
		false,
		quote({ liabilityEndsAtMs: fundedPeriod + 1 }),
	],
	[
		"liability matches funded period",
		true,
		quote({ liabilityEndsAtMs: fundedPeriod }),
		credit({ validUntilMs: fundedPeriod }),
		credit({ validUntilMs: fundedPeriod }, 1),
	],
	["liability exceeds fixed policy", false, sharedWindow(end - 1)],
	["liability meets fixed policy", true, sharedWindow(end)],
	["stale usage credit", false, credit({ validUntilMs: horizon - 1 })],
	["expired cleanup credit", false, credit({ validUntilMs: end - 1 })],
	["expired egress credit", false, credit({ validUntilMs: end - 1 }, 1)],
	["unbound entitlement", false, quote({ entitlementId: "absent" })],
	[
		"unbound component credit",
		false,
		(i) => {
			fixtureEntry(fixtureEntry(i.quotes).components).entitlementId = "absent";
		},
	],
	["foreign credit payer", false, credit({ providerAccountId: "archive" })],
	["disallowed offering", false, credit({ definitionIds: ["foreign"] })],
	["unrestricted offering", true, credit({ definitionIds: [] })],
	["foreign credit period", false, credit({ periodId: "future" })],
	["nonmonetary egress", false, credit({ unit: "request" }, 1)],
	["incomparable usage units", false, usage({ unit: "hours" })],
	[
		"native credit in another unit",
		false,
		quote({ components: [] }),
		credit({ unit: "jobs" }),
	],
	["credit excludes usage", false, credit({ costClasses: ["cleanup"] })],
	["credit excludes cleanup", false, credit({ costClasses: ["usage"] })],
	["component needs named credit class", false, credit({ costClasses: [] }, 1)],
	[
		"scope primary credit to usage",
		true,
		quote({ components: [] }),
		credit({ costClasses: [] }),
	],
	[
		"primary credit covers usage to the horizon",
		true,
		quote({ components: [] }),
		credit({ validUntilMs: horizon }),
	],
	[
		"exact parent headroom",
		true,
		(i) => {
			i.budget.capMicros = headroom.reservedMicros;
		},
	],
	[
		"insufficient parent headroom",
		false,
		(i) => {
			i.budget.capMicros = headroom.reservedMicros - 1;
		},
	],
	[
		"exact destination headroom",
		true,
		(i) => {
			fixtureEntry(i.providerBudgets).capMicros = payerCap;
		},
	],
	[
		"insufficient destination headroom",
		false,
		(i) => {
			fixtureEntry(i.providerBudgets).capMicros = payerCap - 1;
		},
	],
	[
		"missing secondary payer ceiling",
		false,
		(i) => {
			i.providerBudgets.pop();
		},
	],
	[
		"missing primary payer ceiling",
		false,
		cash,
		(i) => {
			i.providerBudgets.shift();
		},
	],
	[
		"parent alone can fund an unitemized quote",
		true,
		cash,
		change({ providerBudgets: [] }),
	],
	["time needs a defined unit", false, usage({ unit: "time-ms" })],
	[
		"month needs a pinned duration",
		false,
		usage({ unit: "time-ms" }),
		quote({ billingUnit: "month" }),
	],
	[
		"time requires integral month",
		false,
		usage({ unit: "time-ms" }),
		quote({ billingUnit: "month", billingPeriodMs: 1.5 }),
	],
	["fractional price", false, quote({ rateMicros: 0.5 })],
	["negative price", false, quote({ rateMicros: -1 })],
	["negative minimum", false, quote({ minimumQuantity: -1 })],
	["infinite minimum", false, quote({ minimumQuantity: Infinity })],
	[
		"out-of-range minimum",
		false,
		quote({ minimumQuantity: Number.MAX_SAFE_INTEGER + 1, rateMicros: 0 }),
	],
	[
		"largest representable minimum",
		true,
		cash,
		quote({ minimumQuantity: Number.MAX_SAFE_INTEGER, rateMicros: 0 }),
	],
	["unsafe gross bill", false, quote({ rateMicros: Number.MAX_SAFE_INTEGER })],
	[
		"fractional native credit must be representable",
		false,
		quote({ billingUnit: "minute", components: [] }),
		usage({ unit: "time-ms", expectedQuantity: 1, boundedQuantity: 1 }),
		credit({ unit: "minute" }),
	],
];
const gateLaw =
	"only candidates with funded dated prices, eligible credits and sufficient payer headroom can be committed";
oracleProperty({
	id: "hosting-candidate-evidence",
	owns: [
		"src/planner/hosting-budget.ts#evaluate",
		"src/planner/hosting-budget.ts#useEntitlement",
		"src/planner/hosting-budget.ts#money",
		"src/planner/hosting-budget.ts#quantity",
		"src/planner/hosting-budget.ts#checkedMicros",
	],
	law: {
		statement:
			"A candidate needs a named quote, evidenced usage, sufficient parent and payer headroom, and credits whose account, class, offering, unit and expiry cover their charge. Refused candidates give a reason.",
		authority: "docs/design/hosting-budget-transitions.md, Money and periods",
		limits:
			"One resource, two payers, one usage horizon, and itemized obligations whose latest possible charge follows the usage horizon.",
	},
	histories: boundaries.map(([name], index) => ({ name, index })),
	label: (h) => h.name,
	model: ({ index }) => fixtureEntry(boundaries, index)[1],
	driver({ index }, observe) {
		const i = prices(base);
		const entry = { ...definition };
		const [, , ...edits] = fixtureEntry(boundaries, index);
		for (const edit of edits) edit(i, entry);
		try {
			const p = createHostingPlanningPass(i);
			const r = p.evaluate("app", entry);
			observe("eligible", r.ok);
			if (r.ok) p.commit("app", entry);
			else observe("refusal identifies the problem", Boolean(r.reason?.trim()));
		} catch (error) {
			observe(
				"eligible",
				error instanceof HostingPlanningError ? false : String(error),
			);
		}
	},
	check: (_, t, eligible) => {
		for (const row of t) {
			const owed = row.checkpoint === "eligible" ? eligible : true;
			const gap = differs(row.checkpoint, gateLaw, row.value, owed);
			if (gap) return gap;
		}
		return pass;
	},
	calibrations: [
		{
			name: "accept absent pricing",
			law: gateLaw,
			history: { enumerated: 1 },
			corrupt: (t) => t.map((e) => ({ ...e, value: true })),
		},
	],
});

const fractionalLaw =
	"each exact fractional claim consumes only the remaining allowance";
oracleProperty({
	id: "hosting-fractional-allowance",
	owns: [
		"src/planner/hosting-budget.ts#claimQuantity",
		"src/planner/hosting-budget.ts#subtract",
	],
	law: {
		statement:
			"Sequential reservations consume the original fractional allowance exactly. Every remaining billable unit is charged at the quoted rate.",
		authority:
			"docs/design/hosting-budget-transitions.md, shared entitlement buckets and bounded variable usage",
		limits:
			"Five equal CPU allocations share one native seconds credit. The model counts whole ticks at a fixed resolution, independently of the planner’s rational arithmetic.",
	},
	histories: [
		{
			name: "CPU microseconds",
			tick: 1e-5,
			rate: 100_000,
			demands: [2, 2, 2, 2, 2],
			credits: [2, 2, 2, 2, 1],
		},
		{
			name: "smallest positive decimal quantity",
			tick: Number.MIN_VALUE,
			rate: 1,
			demands: [1],
			credits: [1],
		},
	],
	label: (h) => h.name,
	model: (h) =>
		h.credits.map((ticks, index) => ({
			claim: ticks * h.tick,
			bill: Math.ceil(
				(fixtureEntry(h.demands, index) - ticks) * h.tick * h.rate,
			),
		})),
	driver(h, observe) {
		const i = prices(base);
		const q = fixtureEntry(i.quotes);
		const credits: readonly number[] = h.credits;
		i.entitlements = [
			{
				...fixtureEntry(i.entitlements),
				unit: "second",
				remainingQuantity: credits.reduce((a, b) => a + b, 0) * h.tick,
			},
		];
		const names = h.demands.map((_, index) => `cpu-${index}`);
		i.quotes = names.map((name) => ({
			...q,
			id: name,
			resourceName: name,
			billingUnit: "second",
			rateMicros: h.rate,
			components: [],
		}));
		i.usages = names.map((name, index) => ({
			resourceName: name,
			unit: "second",
			expectedQuantity: fixtureEntry(h.demands, index) * h.tick,
			boundedQuantity: fixtureEntry(h.demands, index) * h.tick,
		}));
		const p = createHostingPlanningPass(i);
		for (const name of names) {
			try {
				const allocation = p.commit(name, definition);
				observe(name, {
					claim: allocation.reservedEntitlementQuantity,
					bill: allocation.reservedMicros,
				});
			} catch (error) {
				observe(name, String(error));
				return;
			}
		}
	},
	check: (_, t, model) =>
		differs(
			"sequential bill",
			fractionalLaw,
			t.map((e) => e.value),
			model,
		) ?? pass,
	calibrations: [
		{
			name: "forget the final partial credit",
			law: fractionalLaw,
			history: { enumerated: 0 },
			corrupt: (t) => t.slice(0, -1),
		},
	],
});
