import { developerPricing, pricingUnavailable } from "@hobo/economics-pricing";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import * as fc from "fast-check";
import {
	decideQuotedDispatch,
	type QuotedDispatchRequest,
} from "../src/quoted-dispatch.js";
import {
	dispatchQuoteScenario,
	partialDispatchQuoteScenario,
	staleDispatchQuoteScenario,
	zeroCostCommitmentDispatchScenario,
} from "./quoted-dispatch-fixtures.js";

const cents = fc.oneof(
	fc.integer({ min: 0, max: 5000 }),
	fc.constantFrom(99, 100, 101),
);
const offer = fc.record({
	cents,
	currency: fc.constantFrom("USD", "EUR"),
	day: fc.integer({ min: 2, max: 28 }),
});
const mismatches = ["horizon", "start", "action", "tenant"] as const;
const history = fc.record({
	a: offer,
	b: offer,
	reverse: fc.boolean(),
	mismatch: fc.constantFrom("none", ...mismatches),
});
type History = typeof history extends fc.Arbitrary<infer H> ? H : never;
const law = "comparable-commercial-quotes";
const centsText = (n: number) =>
	`${Math.floor(n / 100)}.${String(n % 100).padStart(2, "0")}`;
oracleProperty({
	id: law,
	owns: ["src/quoted-dispatch.ts#decideQuotedDispatch"],
	law: {
		statement:
			"For every set of fully covered quotes, automatic ranking requires matching currencies, tenants, actions and time windows. Within one currency the smallest unused commitment wins, then earliest expiry and provider ID break ties.",
		authority:
			"https://linear.app/quickdeploy-ai/document/provider-pricing-and-commercial-terms-archived-design-ca423c46cc0b §§7.4, 10.9, 10.11",
		limits:
			"Two positive, equal-duration usage obligations covered by monetary commitments; FX conversion is unsupported.",
	},
	histories: {
		arbitrary: history,
		runs: 24,
		fixedSeeds: [714],
		states: [
			"mixed currencies",
			"different decimal scales",
			...mismatches,
			"equal waste",
			"exact tie",
		],
		constructed: [
			{
				name: "cross currency",
				enters: ["mixed currencies"],
				build: (h): History => ({
					...h,
					mismatch: "none",
					a: { ...h.a, currency: "USD" },
					b: { ...h.b, currency: "EUR" },
				}),
			},
			{
				name: "ninety-nine cents versus one dollar",
				enters: ["different decimal scales"],
				build: (h): History => ({
					...h,
					mismatch: "none",
					a: { ...h.a, cents: 99, currency: "USD" },
					b: { ...h.b, cents: 100, currency: "USD" },
				}),
			},
			...mismatches.map((mismatch) => ({
				name: `different ${mismatch}`,
				enters: [mismatch],
				build: (h: History): History => ({
					...h,
					mismatch,
					b: { ...h.b, currency: h.a.currency },
				}),
			})),
			{
				name: "equal cost waste and expiry under reversed input",
				enters: ["exact tie"],
				build: (h): History => ({
					...h,
					b: { ...h.a },
					mismatch: "none",
					reverse: true,
				}),
			},
			{
				name: "equal waste with earlier expiry at b",
				enters: ["equal waste"],
				build: (h): History => ({
					...h,
					mismatch: "none",
					a: { ...h.a, day: 20 },
					b: { ...h.a, day: 10 },
				}),
			},
		],
	},
	reached: (h) => [
		...(h.a.currency === h.b.currency &&
		h.a.cents === h.b.cents &&
		h.a.day === h.b.day &&
		h.mismatch === "none"
			? ["exact tie"]
			: []),
		...(h.mismatch !== "none" ? [h.mismatch] : []),
		...(h.a.cents === h.b.cents ? ["equal waste"] : []),
		...(h.a.currency !== h.b.currency ? ["mixed currencies"] : []),
		...(h.a.cents === 99 && h.b.cents === 100
			? ["different decimal scales"]
			: []),
	],
	model: (h) => {
		if (h.a.currency !== h.b.currency)
			return {
				ranking: [],
				winner: null,
				reason: "candidate quote currencies cannot be compared",
				rejected: ["a:CROSS_CURRENCY", "b:CROSS_CURRENCY"],
			};
		if (h.mismatch !== "none")
			return {
				ranking: [],
				winner: null,
				reason: "candidate quotes must share a tenant, action and time window",
				rejected: ["a:INCOMPARABLE_SCENARIOS", "b:INCOMPARABLE_SCENARIOS"],
			};
		const ranking = (["a", "b"] as const).toSorted(
			(l, r) =>
				h[l].cents - h[r].cents || h[l].day - h[r].day || l.localeCompare(r),
		);
		return { ranking, winner: ranking[0], rejected: [], reason: null };
	},
	driver: (h, observe) => {
		const candidates = (["a", "b"] as const).map((id) => {
			const balance = centsText(1000 + h[id].cents);
			const scenario = zeroCostCommitmentDispatchScenario(
				id,
				`2026-01-${String(h[id].day).padStart(2, "0")}T00:00:00Z`,
				{ remaining: balance, total: balance, used: "0" },
				h[id].currency,
				id === "b" && h.mismatch === "tenant" ? "tenant-b" : "tenant-a",
			);
			if (id === "b" && h.mismatch === "start")
				scenario.at = "2026-01-01T00:15:00Z";
			if (id === "b" && h.mismatch === "action") scenario.action = "place";
			if (id === "b" && h.mismatch === "horizon")
				scenario.horizon = "2026-01-01T00:45:00Z";
			return { providerId: id, scenario };
		});
		try {
			const decision = decideQuotedDispatch({
				dispatchId: "admission",
				category: "runner",
				candidates: h.reverse ? candidates.toReversed() : candidates,
			});
			observe("decision", {
				ranking: decision.ranking.map((r) => r.providerId),
				winner: decision.ok ? decision.selectedProvider : null,
				reason: "reason" in decision ? decision.reason : null,
				rejected: decision.rejectedCandidates.map(
					(r) => `${r.providerId}:${r.code}`,
				),
			});
		} catch (error) {
			observe("decision", { error: String(error) });
		}
	},
	check: (_, trace, expected) =>
		differs("decision", law, trace[0]?.value, expected) ?? pass,
	calibrations: [
		{
			name: "rank incomparable currencies",
			law,
			history: { constructed: "cross currency" },
			corrupt: () => [
				{
					checkpoint: "decision",
					value: {
						ranking: ["a"],
						winner: "a",
						rejected: ["b:CROSS_CURRENCY"],
					},
				},
			],
		},
	],
});

const invoiceCases = [
	"paid pair",
	"stale peer",
	"partial showback",
	"all stale",
	"empty",
	"duplicate",
	"empty provider",
	"empty dispatch",
	"bad objective",
] as const;
const invoiceHistory = fc.record({
	kind: fc.constantFrom(...invoiceCases),
	a: fc.integer({ min: 1, max: 1200 }),
	b: fc.integer({ min: 1, max: 1200 }),
	reverse: fc.boolean(),
});
type InvoiceHistory =
	typeof invoiceHistory extends fc.Arbitrary<infer H> ? H : never;
const invoiceLaw = "auditable-incremental-invoices";
oracleProperty({
	id: invoiceLaw,
	owns: ["src/quoted-dispatch.ts#decideQuotedDispatch"],
	law: {
		statement:
			"Every priced candidate ranks by its incremental bill. Rejected quotes carry a reason, and the public dispatch event identifies the same winner and priced ranking as the decision.",
		authority:
			"https://linear.app/quickdeploy-ai/document/provider-pricing-and-commercial-terms-archived-design-ca423c46cc0b §§6.4, 7.4 and 10.8 and the quoted dispatch public contract",
		limits:
			"Single-currency, per-minute charges, two providers, and stale or malformed requests.",
	},
	histories: {
		arbitrary: invoiceHistory,
		fixedSeeds: [715],
		runs: 30,
		states: [...invoiceCases],
		constructed: invoiceCases.map((kind) => ({
			name: kind,
			enters: [kind],
			build: (h: InvoiceHistory) => ({ ...h, kind }),
		})),
	},
	reached: (h) => [h.kind],
	model: (h) => {
		if (h.kind === "duplicate")
			return { invalid: "candidate providerId values must be unique" };
		if (h.kind === "empty provider")
			return { invalid: "candidate providerId must be a non-empty string" };
		if (h.kind === "empty dispatch")
			return { invalid: "dispatchId must be a non-empty string" };
		if (h.kind === "bad objective")
			return { invalid: "objective must be min-incremental-billed" };
		const valid =
			h.kind === "paid pair"
				? (["a", "b"] as const).toSorted(
						(a, b) => h[a] - h[b] || a.localeCompare(b),
					)
				: h.kind === "stale peer" || h.kind === "partial showback"
					? ["b" as const]
					: [];
		const rejected =
			h.kind === "partial showback"
				? ["a:INCOMPLETE_FINANCIAL_STATE"]
				: h.kind === "stale peer"
					? ["a:STALE_OBSERVATION"]
					: h.kind === "all stale"
						? ["a:STALE_OBSERVATION", "b:STALE_OBSERVATION"]
						: [];
		const ok = valid.length > 0;
		const objective = "min-incremental-billed";
		const budget = { evaluation: "not-evaluated", reservation: "not-created" };
		const schema = "hobo.dispatcher/quote";
		const ranking = valid.map((id, i) => ({
			id,
			rank: i + 1,
			amount: String(h[id] / 10),
			currency: "USD",
			allocated: false,
		}));
		const selected = valid[0] ?? null;
		const event = ok
			? {
					type: "dispatch.Decided",
					dispatchId: "audit",
					category: "runner",
					selected,
					ranking,
					rejected,
					schema,
					objective,
					budget,
				}
			: null;
		const reason = ok
			? null
			: h.kind === "empty"
				? "no dispatch candidates"
				: "no completely priced dispatch candidates";
		return {
			ok,
			selected,
			event,
			rejected,
			ranking,
			schema,
			objective,
			budget,
			reason,
		};
	},
	driver: (h, observe) => {
		const candidates = (["a", "b"] as const).map((id) => ({
			providerId:
				h.kind === "duplicate"
					? "a"
					: h.kind === "empty provider" && id === "a"
						? ""
						: id,
			scenario:
				h.kind === "partial showback" && id === "a"
					? partialDispatchQuoteScenario(id)
					: (h.kind === "stale peer" && id === "a") || h.kind === "all stale"
						? staleDispatchQuoteScenario(id)
						: dispatchQuoteScenario(id, centsText(h[id])),
		}));
		try {
			const request: QuotedDispatchRequest = {
				dispatchId: h.kind === "empty dispatch" ? "" : "audit",
				category: "runner",
				candidates:
					h.kind === "empty"
						? []
						: h.reverse
							? candidates.toReversed()
							: candidates,
			};
			if (h.kind === "bad objective") {
				Reflect.set(request, "objective", "bad");
			}
			const result = decideQuotedDispatch(request);
			const rank = (row: (typeof result.ranking)[number]) => ({
				id: row.providerId,
				rank: row.rank,
				amount: row.incrementalBilled.decimal,
				currency: row.incrementalBilled.currency,
				allocated: "allocatedEffective" in row.quote,
			});
			const reject = (row: (typeof result.rejectedCandidates)[number]) =>
				row.reason.length ? `${row.providerId}:${row.code}` : null;
			const event = result.ok
				? {
						type: result.dispatchEvent.type,
						dispatchId: result.dispatchEvent.data.dispatchId,
						category: result.dispatchEvent.data.category,
						selected: result.dispatchEvent.data.selectedProvider,
						ranking: result.dispatchEvent.data.ranking.map(rank),
						rejected: result.dispatchEvent.data.rejectedCandidates.map(reject),
						schema: result.dispatchEvent.data.schema,
						objective: result.dispatchEvent.data.objective,
						budget: result.dispatchEvent.data.budget,
					}
				: null;
			observe("decision", {
				ok: result.ok,
				selected: result.ok ? result.selectedProvider : null,
				event,
				rejected: result.rejectedCandidates.map(reject),
				ranking: result.ranking.map(rank),
				schema: result.schema,
				objective: result.objective,
				budget: result.budget,
				reason: "reason" in result ? result.reason : null,
			});
		} catch (error) {
			observe("decision", {
				invalid: error instanceof TypeError ? error.message : String(error),
			});
		}
	},
	check: (_, trace, model) =>
		differs("decision", invoiceLaw, trace[0]?.value, model) ?? pass,
	calibrations: [
		{
			name: "rate incomplete inputs as free",
			law: invoiceLaw,
			history: { constructed: "all stale" },
			corrupt: () => [
				{ checkpoint: "decision", value: { ok: true, selected: "a" } },
			],
		},
	],
});

const availabilityStates = [
	"model",
	"unavailable",
	"missing",
	"ambiguous",
	"wrong-provider",
	"partial",
	"missing-state",
	"missing-options",
	"direct",
] as const;
type AvailabilityState = (typeof availabilityStates)[number];
const availabilityLaw = "declared-pricing-and-budget-disclosure";
oracleProperty({
	id: availabilityLaw,
	owns: [
		"src/quoted-dispatch.ts#decideQuotedDispatch",
		"src/quoted-dispatch.ts#BUDGET_DISCLOSURE",
	],
	law: {
		statement:
			"Each candidate needs one valid scoped pricing source; the result and event preserve its model identity and explicitly disclose that no budget check or reservation occurred.",
		authority:
			"packages/internal/economics/pricing/src/availability.ts and the quoted dispatch budget disclosure contract",
		limits:
			"One provider, a complete per-minute USD model, and malformed or unavailable alternatives.",
	},
	histories: {
		arbitrary: fc.record({
			state: fc.constantFrom(...availabilityStates),
			cents: fc.integer({ min: 1, max: 1000 }),
		}),
		fixedSeeds: [717],
		runs: 20,
		states: [...availabilityStates],
		constructed: availabilityStates.map((state) => ({
			name: state,
			enters: [state],
			build: (h: { state: AvailabilityState; cents: number }) => ({
				...h,
				state,
			}),
		})),
	},
	reached: (h) => [h.state],
	model: (h) => {
		const allowed = h.state === "model" || h.state === "direct";
		const code =
			h.state === "unavailable" || h.state === "missing"
				? "PRICING_MODEL_UNAVAILABLE"
				: h.state === "ambiguous"
					? "PRICING_MODEL_INVALID"
					: h.state === "wrong-provider"
						? "PRICING_MODEL_SCOPE_MISMATCH"
						: h.state === "partial" || h.state === "missing-state"
							? "INCOMPLETE_FINANCIAL_STATE"
							: h.state === "missing-options"
								? "INVALID_PRICING_INPUT"
								: null;
		const model =
			h.state === "model"
				? { source: "developer-supplied", modelId: "model-a", revision: "r2" }
				: null;
		const budget = { evaluation: "not-evaluated", reservation: "not-created" };
		return {
			ok: allowed,
			selected: allowed ? "a" : null,
			model,
			hasModel: h.state === "model",
			code,
			budget,
			eventBudget: allowed ? budget : null,
		};
	},
	driver: (h, observe) => {
		const scenario = dispatchQuoteScenario("a", centsText(h.cents));
		if (h.state === "partial" && scenario.options)
			scenario.options.allowPartialFinancialState = true;
		const pricing = developerPricing(
			{
				modelId: "model-a",
				revision: "r2",
				tenantId: "tenant-a",
				providerId: h.state === "wrong-provider" ? "other" : "a",
				providerAccountRef: "a",
				productId: "runner",
			},
			scenario,
		);
		if (h.state === "missing-state") delete scenario.state;
		if (h.state === "missing-options") delete scenario.options;
		const candidate =
			h.state === "direct" ||
			h.state === "partial" ||
			h.state === "missing-state" ||
			h.state === "missing-options"
				? { providerId: "a", scenario }
				: h.state === "missing"
					? { providerId: "a" }
					: h.state === "ambiguous"
						? { providerId: "a", pricing, scenario }
						: {
								providerId: "a",
								pricing:
									h.state === "unavailable"
										? pricingUnavailable("no model")
										: pricing,
							};
		try {
			const result = decideQuotedDispatch({
				dispatchId: "availability",
				category: "runner",
				candidates: [candidate as QuotedDispatchRequest["candidates"][number]],
			});
			observe("decision", {
				ok: result.ok,
				selected: result.ok ? result.selectedProvider : null,
				model: result.ranking[0]?.pricingModel ?? null,
				hasModel: result.ranking[0]
					? Object.hasOwn(result.ranking[0], "pricingModel")
					: false,
				code: result.rejectedCandidates[0]?.code ?? null,
				budget: result.budget,
				eventBudget: result.ok ? result.dispatchEvent.data.budget : null,
			});
		} catch (error) {
			observe("decision", { error: String(error) });
		}
	},
	check: (_, trace, expected) =>
		differs("decision", availabilityLaw, trace[0]?.value, expected) ?? pass,
});

oracleProperty({
	id: "rejections-have-stable-provider-order",
	owns: ["src/quoted-dispatch.ts#decideQuotedDispatch"],
	law: {
		statement:
			"Rejected candidate reasons are ordered by provider ID regardless of whether rejection occurs before or after comparison, and independent of input order.",
		authority:
			"quoted dispatch public contract and deterministic replay requirement",
		limits:
			"Two comparable-work candidates with different currencies and one provider without pricing.",
	},
	histories: [{ reverse: false }, { reverse: true }],
	model: () => [
		"a:CROSS_CURRENCY",
		"b:PRICING_MODEL_UNAVAILABLE",
		"z:CROSS_CURRENCY",
	],
	driver: (h, observe) => {
		const candidates: QuotedDispatchRequest["candidates"] = [
			{ providerId: "a", scenario: dispatchQuoteScenario("a", "1", "USD") },
			{ providerId: "b", pricing: pricingUnavailable("no model") },
			{ providerId: "z", scenario: dispatchQuoteScenario("z", "1", "EUR") },
		];
		try {
			const result = decideQuotedDispatch({
				dispatchId: "ordered-rejections",
				category: "runner",
				candidates: h.reverse ? candidates.toReversed() : candidates,
			});
			observe(
				"rejections",
				result.rejectedCandidates.map(
					(entry) => `${entry.providerId}:${entry.code}`,
				),
			);
		} catch (error) {
			observe("rejections", String(error));
		}
	},
	check: (_, trace, expected) =>
		differs(
			"rejections",
			"stable rejection order",
			trace[0]?.value,
			expected,
		) ?? pass,
});
