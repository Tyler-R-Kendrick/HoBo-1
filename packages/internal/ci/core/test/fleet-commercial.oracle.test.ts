import { create } from "@bufbuild/protobuf";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import * as fc from "fast-check";
import { runnerFinancialModel } from "../../../providers/ci/runner-catalog/src/runner-financial-catalog.js";
import { AccountSchema } from "../src/_generated/ci_pb.js";
import {
	balanceRunnerProviders,
	modelledOfferTerms,
	runnerBudgetPolicy,
} from "../src/runner-routing/index.js";

const terms = {
	"boat-sandbox": {
		rate: 600,
		fee: 20_000_000,
		slots: 100,
		public: true,
		private: true,
		minutes: Infinity,
	},
	"e2b-hobby-4vcpu": {
		rate: 5520,
		fee: 0,
		slots: 10,
		public: true,
		private: true,
		minutes: 60,
	},
	"jog-4vcpu": {
		rate: 2400,
		fee: 0,
		slots: Infinity,
		public: false,
		private: true,
		minutes: Infinity,
	},
	"github-hosted-public": {
		rate: 0,
		fee: 0,
		slots: 20,
		public: true,
		private: false,
		minutes: Infinity,
	},
} as const;
const plans = fc.record({
	id: fc.constantFrom(
		"boat-sandbox" as const,
		"e2b-hobby-4vcpu" as const,
		"jog-4vcpu" as const,
		"github-hosted-public" as const,
	),
	public: fc.boolean(),
	subscribed: fc.boolean(),
	canOpenPlan: fc.boolean(),
	authoredSlots: fc.constantFrom(0, 1, 2, 100),
	running: fc.constantFrom(0, 1, 2, 9, 10, 19, 20, 99, 100),
	minutes: fc.constantFrom(1, 59, 60, 61),
	ceilingOffset: fc.constantFrom(-1, 0, 1),
});
type Plan = typeof plans extends fc.Arbitrary<infer H> ? H : never;
const ready: Plan = {
	id: "boat-sandbox",
	public: true,
	subscribed: true,
	canOpenPlan: false,
	authoredSlots: 0,
	running: 0,
	minutes: 1,
	ceilingOffset: 0,
};
const price = (h: Plan) =>
	terms[h.id].rate * h.minutes + (h.subscribed ? 0 : terms[h.id].fee);
const law = "fleet-commercial-plan";
const cases: readonly [string, Partial<Plan>, "selected" | "refused"][] = [
	[
		"open a new Boat plan",
		{ subscribed: false, canOpenPlan: true },
		"selected",
	],
	["deny a new Boat agreement", { subscribed: false }, "refused"],
	["already subscribed Boat takes its last microdollar", {}, "selected"],
	[
		"both ceilings admit the last E2B slot",
		{ id: "e2b-hobby-4vcpu", authoredSlots: 100, running: 9, minutes: 60 },
		"selected",
	],
	[
		"provider ceiling intersects authored capacity",
		{ id: "e2b-hobby-4vcpu", authoredSlots: 100, running: 10 },
		"refused",
	],
	[
		"authored ceiling intersects provider capacity",
		{ authoredSlots: 1, running: 1 },
		"refused",
	],
	["provider ceiling alone is full", { running: 100 }, "refused"],
	[
		"E2B cannot fund a 61-minute machine",
		{ id: "e2b-hobby-4vcpu", minutes: 61 },
		"refused",
	],
	[
		"Jog serves private repositories",
		{ id: "jog-4vcpu", public: false, authoredSlots: 1 },
		"selected",
	],
	["Jog refuses public repositories", { id: "jog-4vcpu" }, "refused"],
	[
		"free GitHub plan refuses private repositories",
		{ id: "github-hosted-public", public: false },
		"refused",
	],
	["one microdollar below invoice", { ceilingOffset: -1 }, "refused"],
];
oracleProperty({
	id: law,
	owns: ["src/runner-routing/balance.ts#balanceRunnerProviders"],
	law: {
		statement:
			"A planner can place a job only inside both concurrency limits, platform runtime and visibility, and the funded invoice. A new paid agreement requires authorization and its whole fee is due at placement.",
		authority:
			"docs/design/ci-fleet-balancing.md, Financial models and Balancing; packages/internal/ci/src/fleet/models.ts, published evidence for Boat, E2B, Jog and GitHub",
		limits:
			"Four evidenced plans; full-minute jobs on private or public organization repositories with no remaining credits and no queue or machine requirements.",
	},
	histories: {
		arbitrary: plans,
		runs: 32,
		fixedSeeds: [4044],
		states: ["selected", "refused"],
		constructed: cases.map(([name, fields, state]) => ({
			name,
			enters: [state],
			build: () => ({ ...ready, ...fields }),
		})),
	},
	model(h) {
		const plan = terms[h.id];
		const reasons: string[] = [];
		if (!(h.public ? plan.public : plan.private))
			reasons.push("fleet.visibility");
		if (h.minutes > plan.minutes) reasons.push("fleet.runtime");
		if (h.running >= Math.min(plan.slots, h.authoredSlots || Infinity))
			reasons.push("fleet.capacity");
		if (plan.fee && !h.subscribed && !h.canOpenPlan)
			reasons.push("fleet.agreement.new-denied");
		if (price(h) > 0 && h.ceilingOffset < 0)
			reasons.push("fleet.account-budget");
		return { reasons, cost: price(h) };
	},
	driver(h, observe) {
		const model = runnerFinancialModel(h.id);
		if (!model) throw new Error("missing catalog plan");
		const policy = runnerBudgetPolicy(
			create(AccountSchema, { id: "tenant", budgetMicros: 100_000_000 }),
		);
		const capacity = h.authoredSlots
			? { concurrency: h.authoredSlots }
			: undefined;
		const result = balanceRunnerProviders({
			policy,
			exposureMicros: 0,
			activeWork: h.running,
			ceilingMicros: Math.max(0, price(h) + h.ceilingOffset),
			now: "2026-11-10T00:00:00Z",
			allowNewProviderAgreements: h.canOpenPlan,
			members: [
				{
					model,
					enabled: true,
					healthy: true,
					payer: `${model.provider}:account`,
					payerExposureMicros: 0,
					commercial: {
						subscribed: h.subscribed,
						allowanceRemainingMinutes: "0",
					},
					activeJobs: h.running,
					...capacity,
				},
			],
			demand: {
				id: "job",
				minutes: h.minutes,
				repository: {
					ownerType: "organization",
					visibility: h.public ? "public" : "private",
				},
				needsDocker: false,
				isolationRequired: false,
				forkPullRequest: false,
			},
		});
		observe(
			"prices",
			result.ranking.map((c) => c.incrementalBilledMicros),
		);
		observe(
			"refusals",
			result.refusals.map((r) =>
				r.memberId === h.id && r.reason ? r.code : null,
			),
		);
	},
	reached: (_, __, expected) => [
		expected.reasons.length ? "refused" : "selected",
	],
	check(_, trace, expected) {
		const prices = trace.find((e) => e.checkpoint === "prices")?.value;
		const refusals = trace.find((e) => e.checkpoint === "refusals")?.value;
		const valid =
			Array.isArray(refusals) &&
			(expected.reasons.length
				? refusals.length === 1 &&
					expected.reasons.includes(String(refusals[0]))
				: refusals.length === 0);
		return (
			differs(
				"prices",
				law,
				prices,
				expected.reasons.length ? [] : [expected.cost],
			) ??
			differs("refusals", law, valid, true) ??
			pass
		);
	},
	calibrations: [
		{
			name: "waive the new provider's fee",
			law,
			history: { constructed: "open a new Boat plan" },
			corrupt: (trace) =>
				trace.map((e) =>
					e.checkpoint === "prices" ? { ...e, value: [600] } : e,
				),
		},
	],
});

const scenarios = fc.record({
	id: fc.constantFrom("boat-sandbox" as const, "jog-4vcpu" as const),
	kind: fc.constantFrom(
		"ordinary",
		"bad price",
		"unrepresentable price",
		"duplicate",
		"invalid time",
	),
});
type Scenario = typeof scenarios extends fc.Arbitrary<infer H> ? H : never;
const inputs = "fleet-offer-terms-and-inputs";
oracleProperty({
	id: inputs,
	owns: [
		"src/runner-routing/offers.ts#modelledOfferTerms",
		"src/runner-routing/balance.ts#balanceRunnerProviders",
	],
	law: {
		statement:
			"Offer terms preserve the published microdollar rate, allowance, concurrency and evidence. The planner requires valid time and unique members, and returns a priced refusal for an unusable or unrepresentable offer.",
		authority:
			"docs/design/ci-fleet-balancing.md, Financial models and Balancing; packages/internal/ci/src/runner-routing/balance.ts, public balanceRunnerProviders input invariants",
		limits:
			"One known charged Boat or Jog runner with one fully paid minute, or two identically named members. Invalid prices are malformed decimal text or outside the microdollar range.",
	},
	histories: {
		arbitrary: scenarios,
		runs: 20,
		fixedSeeds: [7028],
		states: ["terms", "price refusal", "invalid request"],
		constructed: [
			{
				name: "ordinary paid plan",
				enters: ["terms"],
				build: (): Scenario => ({ id: "boat-sandbox", kind: "ordinary" }),
			},
			{
				name: "Jog prices and credits",
				enters: ["terms"],
				build: (): Scenario => ({ id: "jog-4vcpu", kind: "ordinary" }),
			},
			{
				name: "unparsable offer price",
				enters: ["price refusal"],
				build: (): Scenario => ({ id: "boat-sandbox", kind: "bad price" }),
			},
			{
				name: "price outside integer range",
				enters: ["price refusal"],
				build: (): Scenario => ({
					id: "boat-sandbox",
					kind: "unrepresentable price",
				}),
			},
			{
				name: "duplicate runner identities",
				enters: ["invalid request"],
				build: (): Scenario => ({ id: "boat-sandbox", kind: "duplicate" }),
			},
			{
				name: "missing authoritative time",
				enters: ["invalid request"],
				build: (): Scenario => ({ id: "boat-sandbox", kind: "invalid time" }),
			},
		],
	},
	model(h) {
		const badPrice =
			h.kind === "bad price" || h.kind === "unrepresentable price";
		const invalid = h.kind === "duplicate" || h.kind === "invalid time";
		const plan = terms[h.id];
		return {
			terms: badPrice
				? "TypeError"
				: {
						rate: plan.rate,
						credits: h.id === "boat-sandbox" ? 0 : 2500,
						slots: Number.isFinite(plan.slots) ? plan.slots : null,
						evidence: true,
					},
			outcome: invalid
				? "TypeError"
				: badPrice
					? {
							id: h.id,
							reason: true,
							code:
								h.kind === "bad price"
									? "pricing.INVALID_PRICING_INPUT"
									: "pricing.INVALID_AMOUNT",
						}
					: plan.rate,
			state: invalid ? "invalid request" : badPrice ? "price refusal" : "terms",
		};
	},
	driver(h, observe) {
		const base = runnerFinancialModel(h.id);
		if (!base) throw new Error("missing catalog plan");
		const model = {
			...base,
			usdPerMinute:
				h.kind === "bad price"
					? "no rate"
					: h.kind === "unrepresentable price"
						? "100000000000000"
						: base.usdPerMinute,
		};
		try {
			const offer = modelledOfferTerms(model);
			observe("terms", {
				rate: offer.priceMicrosPerMinute,
				credits: offer.freeMinutes,
				slots: offer.concurrency ?? null,
				evidence:
					offer.sourceUrl === model.evidence.source &&
					offer.observedAt === model.evidence.observedAt &&
					offer.validUntil === model.evidence.validUntil,
			});
		} catch (error) {
			observe(
				"terms",
				error instanceof TypeError ? "TypeError" : "other error",
			);
		}
		const member = {
			model,
			enabled: true,
			healthy: true,
			activeJobs: 0,
			payer: `${model.provider}:account` as const,
			payerExposureMicros: 0,
			commercial: { subscribed: true, allowanceRemainingMinutes: "0" },
		};
		try {
			const result = balanceRunnerProviders({
				policy: runnerBudgetPolicy(
					create(AccountSchema, {
						id: "tenant",
						budgetMicros: Number.MAX_SAFE_INTEGER,
					}),
				),
				exposureMicros: 0,
				activeWork: 0,
				members: h.kind === "duplicate" ? [member, member] : [member],
				now: h.kind === "invalid time" ? "" : "2026-11-10T00:00:00Z",
				allowNewProviderAgreements: false,
				demand: {
					id: "job",
					minutes: 1,
					repository: { visibility: "private", ownerType: "organization" },
					needsDocker: false,
					forkPullRequest: false,
					isolationRequired: false,
				},
			});
			const failure = result.refusals[0];
			observe(
				"outcome",
				failure && result.ranking.length === 0
					? {
							id: failure.memberId,
							reason: Boolean(failure.reason),
							code: failure.code,
						}
					: (result.selected?.incrementalBilledMicros ?? null),
			);
		} catch (error) {
			observe(
				"outcome",
				error instanceof TypeError ? "TypeError" : "other error",
			);
		}
	},
	reached: (_, __, expected) => [expected.state],
	check(_, trace, expected) {
		return (
			differs(
				"terms",
				inputs,
				trace.find((e) => e.checkpoint === "terms")?.value,
				expected.terms,
			) ??
			differs(
				"outcome",
				inputs,
				trace.find((e) => e.checkpoint === "outcome")?.value,
				expected.outcome,
			) ??
			pass
		);
	},
	calibrations: [
		{
			name: "treat an invalid quote as a free job",
			law: inputs,
			history: { constructed: "unparsable offer price" },
			corrupt: (trace) =>
				trace.map((e) => (e.checkpoint === "outcome" ? { ...e, value: 0 } : e)),
		},
	],
});
