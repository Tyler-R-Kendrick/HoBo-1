import {
	type EffectiveInterval,
	isQuoteVector,
	QuoteEngine,
} from "@hobo/economics-pricing";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import { runnerFinancialModel } from "../../../providers/ci/runner-catalog/src/runner-financial-catalog.js";
import type { RunnerFinancialModel } from "../src/runner-routing/models.js";
import {
	runnerQuoteScenario,
	usdToMicrosCeil,
} from "../src/runner-routing/pricing.js";

const ceiling =
	"a USD upper bound is the smallest whole microdollar covering the invoice";
oracleProperty({
	id: "fleet-invoice-microdollars",
	owns: ["src/runner-routing/pricing.ts#usdToMicrosCeil"],
	law: {
		statement:
			"Round a nonnegative exact USD invoice up once. Reject malformed or unrepresentable bounds.",
		authority:
			"packages/internal/ci/README.md, Routing and budgets; packages/pricing/src/decimal.ts, decimal wire grammar",
		limits: "USD decimal strings converted to safe-integer microdollars.",
	},
	histories: [
		["0", 0],
		["1", 1000000],
		["0.000001", 1],
		["0.00000001", 1],
		["1.23456789", 1234568],
		["0.00000200", 2],
		["2.9999999", 3000000],
		["9007199254.740991", 9007199254740991],
		["9007199254.7409911", null],
		["9007199254.740992", null],
		["-0.1", null],
		["-", null],
		["00.1", null],
		["1e-7", null],
	] as const,
	label: ([usd]) => usd,
	model: ([, micros]) => micros,
	driver([usd], observe) {
		try {
			observe("micros", usdToMicrosCeil(usd) ?? null);
		} catch (error) {
			observe("micros", String(error));
		}
	},
	check: (_h, t, e) => differs("micros", ceiling, t[0]?.value, e) ?? pass,
	calibrations: [
		{
			name: "truncate fractions of a microdollar",
			law: ceiling,
			history: { enumerated: 3 },
			corrupt: (t) => t.map((row) => ({ ...row, value: 0 })),
		},
	],
});

const source = "https://runner.example/rates";
const note = "Four-minute job billed on the account's published terms.";
const observed = "2026-11-01T00:00:00Z";
const tenant = "acme";
const product = "dedicated";
const card = "dedicated-rates";
const grant = "dedicated-included-minutes";
const unit = "runner-minute";
const last = "2026-12-31T23:59:59.999Z";
const december = "2026-12-01T00:00:00Z";
const january = "2027-01-01T00:00:00Z";
const validUntil = "2027-01-15T00:00:00Z";
const midnight = "2026-12-02T00:00:00Z";

const inputs = [
	{
		name: "opening plan, partly exhausted monthly allowance",
		subscribed: false,
		prepaid: true,
		left: "2",
		at: midnight,
		until: validUntil,
		horizon: last,
		invoice: "20.024",
	},
	{
		name: "existing plan, remaining allowance observed zero",
		subscribed: true,
		prepaid: true,
		left: "0",
		at: midnight,
		until: validUntil,
		horizon: last,
		invoice: "0.048",
	},
	{
		name: "full monthly grant, evidence expires before month-end",
		subscribed: true,
		prepaid: true,
		at: midnight,
		until: "2026-12-02T00:04:00Z",
		horizon: "2026-12-02T00:04:00Z",
		invoice: "0",
	},
	{
		name: "pure metered plan",
		subscribed: true,
		prepaid: false,
		at: midnight,
		until: validUntil,
		horizon: last,
		invoice: "0.048",
	},
	{
		name: "last nanosecond of the billing month",
		subscribed: false,
		prepaid: true,
		left: "2",
		at: "2026-12-31T23:59:59.999999999Z",
		until: validUntil,
		horizon: last,
		invoice: "20.024",
	},
] as const;
type History = (typeof inputs)[number];

function financialModel(prepaid: boolean, until: string): RunnerFinancialModel {
	const original = runnerFinancialModel("github-hosted-private");
	if (!original) throw new Error("missing catalog model");
	const metered: RunnerFinancialModel = {
		...original,
		id: product,
		provider: "custom",
		billing: prepaid ? "per-second" : "per-minute-ceil",
		usdPerMinute: "0.012",
		evidence: {
			source,
			note,
			observedAt: observed,
			validUntil: until,
			derived: false,
		},
	};
	return prepaid
		? { ...metered, monthlyFreeMinutes: "10", monthlyFeeUsd: "20" }
		: metered;
}
const accounting =
	"one provider invoice binds this account's tariff, allowance and evidence";
oracleProperty({
	id: "fleet-quoted-invoice",
	owns: [
		"src/runner-routing/pricing.ts#runnerQuoteScenario",
		"src/runner-routing/pricing.ts#MINUTE_METER",
		"src/runner-routing/pricing.ts#WHOLE_MINUTE_CEILING",
		"src/runner-routing/pricing.ts#monthStart",
		"src/runner-routing/pricing.ts#nextMonthStart",
		"src/runner-routing/pricing.ts#compact",
		"src/runner-routing/pricing.ts#billingInstant",
	],
	law: {
		statement:
			"The account is quoted for one job using its live rate, included minutes, opening fee and UTC billing month. Its auditable scenario identifies the measured usage, scoped grant, agreement and evidence that support the invoice.",
		authority:
			"docs/design/ci-fleet-balancing.md, Financial models; @hobo/pricing PricingCatalog, ProviderAgreement, GrantScope and QuoteScenario contracts",
		limits:
			"A metered account and a monthly plan, first or later use, with full, depleted or partially consumed allowances.",
	},
	histories: inputs,
	label: (h) => h.name,
	model(h: History) {
		const at = h.at.includes("999999999") ? last : h.at;
		const remaining = "left" in h ? h.left : "10";
		const evidence = [source, observed, observed, h.until, true];
		const bound = [observed, h.until];
		return {
			invoice: h.invoice,
			action: "dispatch",
			at,
			horizon: h.horizon,
			meter: [
				product,
				"custom",
				unit,
				"minute",
				"sum",
				h.prepaid ? null : ["event", "1", "ceil"],
			],
			rate: [
				card,
				"2026-11-01",
				"USD",
				bound,
				h.prepaid
					? [
							"plan",
							"itemized",
							"monthly",
							"advance",
							"20",
							"USD",
							"plan",
							"none",
						]
					: null,
				["usage", "itemized", unit, "arrears", "0.012", "USD"],
			],
			allowance: h.prepaid
				? [
						grant,
						tenant,
						"10",
						"minute",
						[[product], [card], ["usage"], [unit]],
						"monthly",
						[december, january],
						["0", true],
						"overage",
						evidence,
					]
				: null,
			balance: h.prepaid ? [grant, remaining, "minute", "0", "minute"] : null,
			account: [
				tenant,
				"1",
				"commercial-state",
				at,
				"complete",
				product,
				tenant,
				product,
				product,
				"active",
				bound,
				card,
				bound,
				["monthly", december, "UTC"],
				h.subscribed ? "1" : "0",
				[false, "none", "0", "USD"],
				evidence,
			],
			observation: [source, observed, h.until, note],
			event: [
				product,
				product,
				"add",
				h.subscribed ? (h.prepaid ? { plan: "0" } : {}) : { plan: "1" },
				unit,
				"4",
				"minute",
				at,
			],
			rating: [false, false, "provider-actual", "marginal-consume"],
		};
	},
	driver(h, observe) {
		try {
			const s = runnerQuoteScenario({
				model: financialModel(h.prepaid, h.until),
				state:
					"left" in h
						? { subscribed: h.subscribed, allowanceRemainingMinutes: h.left }
						: { subscribed: h.subscribed },
				minutes: 4,
				tenantId: tenant,
				at: h.at,
			});
			const result = QuoteEngine.quote(s),
				p = s.catalog?.products[0],
				m = p?.meters[0],
				c = s.catalog?.rateCards[0],
				f = c?.charges.find((x) => x.variant.case === "fixed"),
				u = c?.charges.find((x) => x.variant.case === "usage");
			const fixed = f?.variant.case === "fixed" ? f.variant.value : undefined,
				usage = u?.variant.case === "usage" ? u.variant.value : undefined,
				price = usage?.price.case === "perUnit" ? usage.price.value : undefined;
			const a = s.catalog?.allowances[0],
				b = s.state?.allowances[0],
				account = s.state?.agreements[0],
				period = account?.billingPeriod,
				schedule = account?.rateSchedule[0],
				observation = s.state?.observations[0],
				event = s.candidate[0],
				measurement = event?.usage[0];
			const bounds = (b?: EffectiveInterval) => [b?.start, b?.end];
			const evidence = (e?: {
				source: string;
				observedAt: string;
				validFrom: string;
				validUntil: string;
				evidenceHash: string;
			}) => [
				e?.source,
				e?.observedAt,
				e?.validFrom,
				e?.validUntil,
				/^sha256:[a-f0-9]{64}$/.test(e?.evidenceHash ?? ""),
			];
			observe("quote", {
				invoice: isQuoteVector(result)
					? result.incremental?.billed?.decimal
					: result.code,
				action: s.action,
				at: s.at,
				horizon: s.horizon,
				meter: [
					p?.id,
					p?.providerId,
					m?.dimension,
					m?.unit,
					m?.aggregation,
					m?.rounding
						? [m.rounding.scope, m.rounding.multiple, m.rounding.mode]
						: null,
				],
				rate: [
					c?.id,
					c?.version,
					c?.currency,
					bounds(c?.effective),
					fixed
						? [
								f?.base?.id,
								f?.base?.invoiceBehavior,
								fixed.cadence,
								fixed.timing,
								fixed.amount?.decimal,
								fixed.amount?.currency,
								fixed.quantityDimension,
								fixed.proration,
							]
						: null,
					[
						u?.base?.id,
						u?.base?.invoiceBehavior,
						usage?.dimension,
						usage?.timing,
						price?.decimal,
						price?.currency,
					],
				],
				allowance: a
					? [
							a.id,
							a.tenantId,
							a.included?.decimal,
							a.included?.unit,
							[
								a.scope?.productIds,
								a.scope?.rateCardIds,
								a.scope?.chargeIds,
								a.scope?.dimensions,
							],
							a.recurrence?.interval,
							bounds(a.effective),
							[a.rollover?.max, a.rollover?.reset],
							a.exhaustion,
							evidence(a.evidence),
						]
					: null,
				balance: b
					? [
							b.grant?.id,
							b.remaining?.decimal,
							b.remaining?.unit,
							b.used?.decimal,
							b.used?.unit,
						]
					: null,
				account: [
					s.state?.tenantId,
					String(s.state?.seq),
					s.state?.view,
					s.state?.asOf,
					s.state?.completeness,
					account?.id,
					account?.tenantId,
					account?.providerAccountRef,
					account?.productId,
					account?.status,
					bounds(account?.term),
					schedule?.rateCardId,
					bounds(schedule?.effective),
					[period?.interval, period?.anchor, period?.timeZone],
					account?.quantities.plan,
					[
						account?.cancellation?.allowed,
						account?.cancellation?.refund,
						account?.cancellation?.fee?.decimal,
						account?.cancellation?.fee?.currency,
					],
					evidence(account?.evidence),
				],
				observation: [
					observation?.source,
					observation?.observedAt,
					observation?.validUntil,
					observation?.detail,
				],
				event: [
					event?.productRef,
					event?.agreementRef,
					event?.direction,
					event?.quantities,
					measurement?.dimension,
					measurement?.quantity?.decimal,
					measurement?.quantity?.unit,
					measurement?.observedAt,
				],
				rating: [
					s.options?.allowNewProviderAgreement,
					s.options?.allowCancellation,
					s.options?.amortization,
					s.options?.allocationConvention,
				],
			});
		} catch (error) {
			observe("quote", { error: String(error) });
		}
	},
	check: (_h, t, e) => differs("quote", accounting, t[0]?.value, e) ?? pass,
	calibrations: [
		{
			name: "bill the opening fee twice",
			law: accounting,
			history: { enumerated: 0 },
			corrupt: (t) =>
				t.map((row) => ({
					...row,
					value: { ...Object(row.value), invoice: "40.024" },
				})),
		},
	],
});

const refusal = "unfunded execution time cannot produce an invoice";
oracleProperty({
	id: "fleet-unfunded-quote",
	owns: [
		"src/runner-routing/pricing.ts#runnerQuoteScenario",
		"src/runner-routing/pricing.ts#billingInstant",
	],
	law: {
		statement:
			"A direct quote request must have a valid clock and whole positive runtime, covered in full by a provider observation. Its pricing engine cannot issue a paid invoice otherwise.",
		authority:
			"packages/internal/ci/README.md, Routing and budgets; docs/design/ci-fleet-balancing.md, Placement",
		limits:
			"One-minute evidence at whole-millisecond or native nanosecond precision and malformed request clocks and durations.",
	},
	histories: [
		["2026-12-02T00:00:00Z", 4, "2026-12-02T00:01:00Z", "denied"],
		["2026-12-02T00:00:00.000000001Z", 1, "2026-12-02T00:01:00Z", "denied"],
		["2026-12-02T00:00:00Z", 0, validUntil, "invalid"],
		["2026-12-02T00:00:00Z", 1.5, validUntil, "invalid"],
		["unknown", 1, validUntil, "invalid"],
	] as const,
	model: ([, , , result]) => result,
	driver([at, minutes, until], observe) {
		try {
			const s = runnerQuoteScenario({
				model: financialModel(false, until),
				state: { subscribed: true },
				tenantId: tenant,
				at,
				minutes,
			});
			observe(
				"invoice",
				isQuoteVector(QuoteEngine.quote(s)) ? "issued" : "denied",
			);
		} catch (error) {
			observe("invoice", error instanceof TypeError ? "invalid" : "failed");
		}
	},
	check: (_h, t, e) => differs("invoice", refusal, t[0]?.value, e) ?? pass,
	calibrations: [
		{
			name: "forecast four minutes from a one-minute observation",
			law: refusal,
			history: { enumerated: 0 },
			corrupt: (t) => t.map((row) => ({ ...row, value: "issued" })),
		},
	],
});

const invalidScenarioLaw = "runner-pricing-input-bounds";
oracleProperty({
	id: invalidScenarioLaw,
	owns: ["src/runner-routing/pricing.ts#runnerQuoteScenario"],
	law: {
		statement:
			"An oversized runner identifier cannot be converted into a pricing scenario; the boundary refuses it with the runner-model error.",
		authority:
			"packages/internal/economics/pricing/src/json.ts, bounded pricing inputs; apps/site/src/pages/ci/fleet-balancing.md, price evidence",
		limits:
			"One otherwise valid quoted runner with an identifier exceeding the pricing string bound.",
	},
	histories: [{ length: 5000 }],
	model: () => true,
	driver(h, observe) {
		const model = financialModel(false, validUntil);
		try {
			runnerQuoteScenario({
				model: { ...model, id: "x".repeat(h.length) },
				state: { subscribed: true },
				tenantId: tenant,
				minutes: 1,
				at: midnight,
			});
			observe("refused", false);
		} catch (error) {
			observe(
				"refused",
				error instanceof TypeError &&
					error.message.startsWith("runner model ") &&
					error.message.endsWith(" is not a pricing scenario"),
			);
		}
	},
	check: (_h, trace, expected) =>
		differs("refused", invalidScenarioLaw, trace[0]?.value, expected) ?? pass,
	calibrations: [
		{
			name: "accept oversized model",
			law: invalidScenarioLaw,
			history: { enumerated: 0 },
			corrupt: (trace) => trace.map((entry) => ({ ...entry, value: false })),
		},
	],
});
