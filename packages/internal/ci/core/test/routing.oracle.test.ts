import { create } from "@bufbuild/protobuf";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import * as fc from "fast-check";
import { githubCiProviders as oracleProviders } from "../../../providers/ci/runner-catalog/src/provider-contracts.js";
import {
	type Account,
	AccountSchema,
	type Lease,
	LeaseSchema,
	type Offer,
	OfferSchema,
	SandboxAllowanceSchema,
	SandboxPricingSchema,
} from "../src/_generated/ci_pb.js";
import {
	type CiRoutingOptions,
	compareCiRoutingCandidates,
	providerOffer,
	route,
} from "../src/routing.js";

const nowMs = Date.UTC(2026, 9, 26, 12);
const timestamp = (offset: number) => new Date(nowMs + offset).toISOString();
const now = timestamp(0);
const ciReadme =
	"packages/internal/ci/README.md, Routing and Apply routing and budgets";

function offer(
	id: string,
	provider: string,
	fields: Partial<Omit<Offer, "$typeName" | "$unknown">> = {},
) {
	return create(OfferSchema, {
		id,
		provider,
		providerAccountId: id,
		backend: "gh-actions",
		runsOn: "ubuntu-24.04",
		enabled: true,
		bridgeAcknowledged: true,
		observedAt: now,
		validUntil: timestamp(3_600_000),
		sourceUrl: "https://example.test/usage",
		priceMicrosPerMinute: 1,
		budgetMicros: 10000,
		concurrency: 2,
		...fields,
	});
}

function account(
	offers: Offer[],
	fields: Partial<Omit<Account, "$typeName" | "$unknown">> = {},
) {
	return create(AccountSchema, {
		id: "ci",
		maxRuntimeMinutes: 1,
		startupMinutes: 1,
		budgetMicros: 10000,
		offers,
		...fields,
	});
}

function policy(objective = "min-cost") {
	return {
		schemaVersion: "hobo.budget-policy/v1",
		tenantId: "tenant",
		budgetId: "ci",
		periodId: "period",
		revision: "r1",
		workloads: ["ci"],
		currency: "USD",
		limitMicros: 10000,
		objective,
		enforcement: "conservative",
		periodKind: "manual",
		constraints: [],
	};
}

function selection(
	a: Account,
	leases: Lease[] = [],
	options: Partial<CiRoutingOptions> = {},
) {
	try {
		const result = route(a, leases, now, {
			providers: oracleProviders,
			...options,
		});
		return result
			? {
					id: result.offer.id,
					minutes: result.minutes,
					freeMinutes: result.freeMinutes,
					paidMicros: result.paidMicros,
					requiresNativeBound: result.requiresNativeBound,
				}
			: null;
	} catch (error) {
		return { error: String(error) };
	}
}

const objective = fc.constantFrom("min-cost", "maximize-credits");
const quote = fc.record({
	price: fc.integer({ min: 0, max: 12 }),
	freeQuarters: fc.integer({ min: 0, max: 32 }),
});
const rankHistory = fc.record({
	policyOnly: fc.boolean(),
	objective: fc.constantFrom("", "min-cost", "maximize-credits"),
	shared: fc.boolean(),
	runtime: fc.integer({ min: 1, max: 5 }),
	github: quote,
	arc: quote,
	blacksmith: quote,
});
type Generated<A> = A extends fc.Arbitrary<infer H> ? H : never;
type RankHistory = Generated<typeof rankHistory>;

function bestQuotes(h: RankHistory) {
	const minutes = h.runtime + 1;
	const quotes = (["github", "arc", "blacksmith"] as const).map((id) => {
		const input = h[id];
		const quarters = Math.min(input.freeQuarters, minutes * 4);
		return {
			id,
			minutes,
			freeMinutes: quarters / 4,
			paidMicros: Math.ceil(((minutes * 4 - quarters) * input.price) / 4),
			requiresNativeBound: false,
		};
	});
	const credited = quotes.filter((q) => q.freeMinutes > 0);
	const eligible =
		h.objective === "maximize-credits" && credited.length ? credited : quotes;
	const lowest = Math.min(...eligible.map((q) => q.paidMicros));
	const cheapest = eligible.filter((q) => q.paidMicros === lowest);
	const free = cheapest.filter((q) => q.freeMinutes > 0);
	return free.length ? free : cheapest;
}

const rankingLaw = "routing-objective";
oracleProperty({
	id: rankingLaw,
	work: { ratio: 1.03 },
	owns: ["src/routing.ts#route"],
	law: {
		statement:
			"For every host-minute offer set, the objective selects an eligible optimum with the complete reservation and the same winner in either offer order. The decision and its candidate rationales report the resolved objective.",
		authority: ciReadme,
		limits:
			"Equal objective scores leave the dispatcher free to choose a deterministic winner.",
	},
	histories: {
		arbitrary: rankHistory,
		runs: 50,
		fixedSeeds: [4728],
		states: ["cheaper GitHub"],
		constructed: [
			{
				name: "GitHub beats paid fleet",
				enters: ["cheaper GitHub"],
				build: (base): RankHistory => ({
					...base,
					shared: false,
					objective: "min-cost",
					github: { price: 1, freeQuarters: 0 },
					arc: { price: 5, freeQuarters: 0 },
					blacksmith: { price: 10, freeQuarters: 0 },
				}),
			},
		],
	},
	reached: (h) =>
		h.github.freeQuarters === 0 &&
		h.arc.freeQuarters === 0 &&
		h.blacksmith.freeQuarters === 0 &&
		h.github.price < Math.min(h.arc.price, h.blacksmith.price)
			? ["cheaper GitHub"]
			: [],
	model: bestQuotes,
	driver: (h, observe) => {
		const priced = (q: typeof h.github) => ({
			priceMicrosPerMinute: q.price,
			freeMinutes: q.freeQuarters / 4,
		});
		const offers = [
			offer("github", "github", priced(h.github)),
			offer("arc", "kubernetes", priced(h.arc)),
			offer("blacksmith", "blacksmith", priced(h.blacksmith)),
		];
		const fields = {
			maxRuntimeMinutes: h.runtime,
			routingStrategy: h.shared && h.policyOnly ? "" : h.objective,
			budgetPolicy: h.shared ? policy(h.objective || "min-cost") : undefined,
		};
		const a = account(offers, fields);
		observe("original", selection(a));

		observe("reversed", selection(account(offers.toReversed(), fields)));
		try {
			const result = route(a, [], now, { providers: oracleProviders });
			const event = result?.decision.data;
			observe("dispatch", {
				objective: event?.objective,
				winner: event?.selectedProvider,
				rationales: event?.candidates
					.map((candidate) => ({
						id: candidate.provider,
						objective: candidate.rationale.split("; ")[0],
						free: candidate.rationale
							.split("; ")
							.find((part) => part.startsWith("freeUnits=")),
						paid: candidate.rationale
							.split("; ")
							.find((part) => part.startsWith("paidUnits=")),
						effectiveMarginalCost: candidate.effectiveMarginalCost,
					}))
					.sort((left, right) => left.id.localeCompare(right.id)),
			});
		} catch (error) {
			observe("dispatch", { error: String(error) });
		}
	},
	check: (h, trace, expected) => {
		const actual = trace[0]?.value;
		const match = expected.find(
			(candidate) => !differs("original", rankingLaw, actual, candidate),
		);
		if (match) {
			const effective = h.objective || "min-cost";
			const rationales = expected
				.map((candidate) => ({
					id: candidate.id,
					objective: `objective=${effective}`,
					free: `freeUnits=${candidate.freeMinutes}`,
					paid: `paidUnits=${candidate.minutes - candidate.freeMinutes}`,
					effectiveMarginalCost: Number(
						(
							((candidate.minutes - candidate.freeMinutes) *
								h[candidate.id].price) /
							candidate.minutes
						).toFixed(12),
					),
				}))
				.sort((left, right) => left.id.localeCompare(right.id));
			return (
				differs("reversed", rankingLaw, trace[1]?.value, actual) ??
				differs("dispatch", rankingLaw, trace[2]?.value, {
					objective: effective,
					winner: match.id,
					rationales,
				}) ??
				pass
			);
		}
		return (
			differs(
				"original",
				rankingLaw,
				actual,
				expected,
				"selected reservation must be an eligible optimum",
			) ?? pass
		);
	},
	calibrations: [
		{
			name: "drop affordable GitHub offer",
			law: rankingLaw,
			history: { constructed: "GitHub beats paid fleet" },
			corrupt: (trace) => trace.map((entry) => ({ ...entry, value: null })),
		},
	],
});

type Reservation = {
	id: string;
	minutes: number;
	freeMinutes: number;
	paidMicros: number;
	requiresNativeBound: boolean;
};
function reservation(
	id: string,
	minutes: number,
	freeMinutes: number,
	paidMicros: number,
	requiresNativeBound = false,
): Reservation {
	return { id, minutes, freeMinutes, paidMicros, requiresNativeBound };
}

function admissionLaw<H>(
	id: string,
	statement: string,
	authority: string,
	limits: string,
	arbitrary: fc.Arbitrary<H>,
	witness: NoInfer<H>,
	model: (h: H) => Reservation | null,
	drive: (h: H) => ReturnType<typeof selection>,
) {
	oracleProperty({
		id,
		work: { ratio: 1 },
		owns: ["src/routing.ts#route"],
		law: { statement, authority, limits },
		histories: {
			arbitrary,
			runs: 45,
			fixedSeeds: [4201],
			states: ["funded"],
			constructed: [
				{ name: "funded boundary", enters: ["funded"], build: () => witness },
			],
		},
		model,
		reached: (_, __, expected) => (expected === null ? [] : ["funded"]),
		driver: (h, observe) => observe("route", drive(h)),
		check: (_, observations, expected) =>
			differs("route", id, observations[0]?.value, expected) ?? pass,
		calibrations: [
			{
				name: "queue a funded offer",
				law: id,
				history: { constructed: "funded boundary" },
				corrupt: () => [{ checkpoint: "route", value: null }],
			},
		],
	});
}

const minutes = fc.integer({ min: 1, max: 8 });
const edge = fc.constantFrom(-1, 0, 1);
const activity = fc.constantFrom(
	"reserved",
	"dispatching",
	"dispatched",
	"claiming",
	"running",
	"uncertain",
);
const eligibility = fc.record({
	enabled: fc.boolean(),
	acknowledged: fc.boolean(),
	runtime: minutes,
	startup: minutes,
	evidenceOffset: edge,
	observedOffset: edge,
	accountSnapshot: fc.constantFrom(
		"absent",
		"previous",
		"equal",
		"future",
		"invalid",
	),
	active: fc.integer({ min: 0, max: 3 }),
	capacity: fc.integer({ min: 1, max: 3 }),
	state: activity,
});
admissionLaw(
	"offer-eligibility",
	"For every host-minute offer, admission requires acknowledgement, enabled capacity and pricing evidence covering the full startup and execution interval.",
	ciReadme,
	"The only offer in this history has zero cost and a single payer.",
	eligibility,
	{
		enabled: true,
		acknowledged: true,
		runtime: 1,
		startup: 1,
		evidenceOffset: 0,
		observedOffset: 0,
		accountSnapshot: "equal",
		active: 1,
		capacity: 2,
		state: "uncertain",
	},
	(h) =>
		h.enabled &&
		h.acknowledged &&
		h.active < h.capacity &&
		h.evidenceOffset >= 0 &&
		h.observedOffset <= 0 &&
		["absent", "previous", "equal"].includes(h.accountSnapshot)
			? reservation("spot", h.runtime + h.startup, 0, 0)
			: null,
	(h) => {
		const o = offer("spot", "depot", {
			priceMicrosPerMinute: 0,
			enabled: h.enabled,
			bridgeAcknowledged: h.acknowledged,
			concurrency: h.capacity,
			observedAt: timestamp(h.observedOffset),
			validUntil: timestamp((h.runtime + h.startup) * 60000 + h.evidenceOffset),
		});
		const leases = Array.from({ length: h.active }, () =>
			create(LeaseSchema, {
				accountId: "ci",
				provider: "depot",
				providerAccountId: "spot",
				state: h.state,
			}),
		);
		return selection(
			account([o], {
				maxRuntimeMinutes: h.runtime,
				startupMinutes: h.startup,
				usageObservedAt: {
					absent: "",
					previous: timestamp(-1),
					equal: now,
					future: timestamp(1),
					invalid: "unknown",
				}[h.accountSnapshot],
			}),
			leases,
		);
	},
);

const balance = fc.record({
	total: fc.integer({ min: 2, max: 10 }),
	free: fc.integer({ min: 0, max: 8 }),
	accountSpent: fc.integer({ min: 1, max: 40 }),
	providerSpent: fc.integer({ min: 1, max: 40 }),
	hold: fc.integer({ min: 0, max: 12 }),
	price: fc.integer({ min: 0, max: 15 }),
	accountMargin: edge,
	providerMargin: edge,
	sharedMargin: edge,
	common: fc.boolean(),
});
admissionLaw(
	"reservation-ceilings",
	"For every affordable host reservation, all applicable ceilings include the exact projected total after spend and outstanding commitments.",
	"docs/design/shared-budget-policy.md, Extensible constraints",
	"Covers monetary caps for a single native payer.",
	balance,
	{
		total: 2,
		free: 1,
		accountSpent: 1,
		providerSpent: 1,
		hold: 1,
		price: 2,
		accountMargin: 0,
		providerMargin: 0,
		sharedMargin: 0,
		common: true,
	},
	(h) =>
		h.accountMargin >= 0 &&
		h.providerMargin >= 0 &&
		(!h.common || h.sharedMargin >= 0)
			? reservation(
					"spot",
					h.total,
					Math.min(h.free, h.total),
					Math.max(0, h.total - h.free) * h.price,
				)
			: null,
	(h) => {
		const charge = Math.max(0, h.total - h.free) * h.price;
		const exposure = h.accountSpent + h.hold + charge;
		const o = offer("spot", "depot", {
			freeMinutes: h.free,
			priceMicrosPerMinute: h.price,
			spentMicros: h.providerSpent,
			budgetMicros: h.providerSpent + h.hold + charge + h.providerMargin,
		});
		const a = account([o], {
			maxRuntimeMinutes: h.total - 1,
			spentMicros: h.accountSpent,
			budgetMicros: exposure + h.accountMargin,
			budgetPolicy: h.common
				? { ...policy(), limitMicros: exposure + h.sharedMargin }
				: undefined,
		});
		const held = create(LeaseSchema, {
			accountId: "ci",
			provider: "depot",
			providerAccountId: "spot",
			state: "uncertain",
			reservedPaidMicros: h.hold,
		});
		return selection(a, [held]);
	},
);

const snapshot = fc.record({
	precision: fc.constantFrom("millisecond", "nanosecond"),
	snapshotAge: fc.integer({ min: 1, max: 12 }),
	completionOffset: edge,
	clock: fc.constantFrom("usage", "settled"),
	budget: fc.integer({ min: 0, max: 12 }),
	rate: fc.integer({ min: 0, max: 5 }),
	billedFree: fc.integer({ min: 0, max: 2 }),
	settledPaid: fc.integer({ min: 0, max: 5 }),
});
admissionLaw(
	"settlement-watermark",
	"For every completed lease, charge its free and paid usage until a strictly newer snapshot covers the completion.",
	"packages/internal/ci/test/routing.test.ts, same clock tick",
	"Usage and account snapshots here have the same observation time.",
	snapshot,
	{
		precision: "nanosecond",
		snapshotAge: 1,
		completionOffset: -1,
		clock: "usage",
		budget: 2,
		rate: 1,
		billedFree: 1,
		settledPaid: 1,
	},
	(h) => {
		const included = h.completionOffset < 0;
		const charge = included ? 0 : h.billedFree * h.rate;
		return charge + (included ? 0 : h.settledPaid) <= h.budget
			? reservation("spot", 2, included ? 2 : 2 - h.billedFree, charge)
			: null;
	},
	(h) => {
		const instant = timestamp(-h.snapshotAge);
		const fine = (delta: number) =>
			`${instant.slice(0, -1)}${String(2 + delta).padStart(6, "0")}Z`;
		const observed = h.precision === "nanosecond" ? fine(0) : instant;
		const completed =
			h.precision === "nanosecond"
				? fine(h.completionOffset)
				: timestamp(-h.snapshotAge + h.completionOffset);
		const o = offer("spot", "depot", {
			observedAt: observed,
			freeMinutes: 2,
			priceMicrosPerMinute: h.rate,
		});
		const done = create(LeaseSchema, {
			accountId: "ci",
			offerId: "spot",
			provider: "depot",
			providerAccountId: "spot",
			state: "completed",
			paidMicros: h.settledPaid,
			billedFreeMinutes: h.billedFree,
			usageCompletedAt: h.clock === "usage" ? completed : "",
			settledAt: h.clock === "settled" ? completed : now,
		});
		return selection(
			account([o], { usageObservedAt: observed, budgetMicros: h.budget }),
			[done],
		);
	},
);

const funding = fc.record({
	phase: fc.constantFrom("plan" as const, "admit" as const),
	strict: fc.boolean(),
	total: minutes,
	fundedOffset: edge,
	price: fc.integer({ min: 0, max: 5 }),
});
admissionLaw(
	"funded-plan-and-admission",
	"For every funded interval, strict planning marks the outstanding native bound and admission without that bound refuses.",
	"docs/design/shared-budget-policy.md, Enforcement",
	"Checks conservative host liability at the plan/admit boundary.",
	funding,
	{ phase: "plan", strict: true, total: 2, fundedOffset: 0, price: 0 },
	(h) =>
		h.fundedOffset >= 0 && (!h.strict || h.phase === "plan")
			? reservation("spot", h.total + 1, 0, (h.total + 1) * h.price, h.strict)
			: null,
	(h) => {
		const budgetPolicy = {
			...policy(),
			periodKind: "fixed-window",
			periodStartsAtMs: nowMs - 1,
			periodEndsAtMs: nowMs + (h.total + 1) * 60000 + h.fundedOffset,
			enforcement: h.strict ? "strict" : "conservative",
		};
		const o = offer("spot", "depot", { priceMicrosPerMinute: h.price });
		return selection(
			account([o], { maxRuntimeMinutes: h.total, budgetPolicy }),
			[],
			{ phase: h.phase },
		);
	},
);

const payer = fc.record({
	native: fc.constantFrom("same", "tenant:ci", "123"),
	otherSpent: fc.integer({ min: 0, max: 20 }),
	spent: fc.integer({ min: 0, max: 12 }),
	price: fc.integer({ min: 0, max: 12 }),
	target: fc.constantFrom(
		"depot" as const,
		"blacksmith" as const,
		"unqualified" as const,
	),
	cap: fc.integer({ min: 0, max: 32 }),
});
admissionLaw(
	"payer-isolation",
	"For every targeted provider ceiling, only that provider and native account contribute its exposure, including its proposed reservation.",
	"docs/design/shared-budget-policy.md, provider.cost",
	"Inactive offers still contribute measurements to conjunctive constraints.",
	payer,
	{
		native: "same",
		otherSpent: 1,
		spent: 0,
		price: 5,
		target: "depot",
		cap: 10,
	},
	(h) => {
		const expectedCosts = {
			unqualified: Infinity,
			depot: h.spent + 2 * h.price,
			blacksmith: h.otherSpent,
		};
		return expectedCosts[h.target] <= h.cap
			? reservation("spot", 2, 0, 2 * h.price)
			: null;
	},
	(h) => {
		const depot = offer("spot", "depot", {
			providerAccountId: h.native,
			priceMicrosPerMinute: h.price,
			spentMicros: h.spent,
		});
		const other = offer("other", "blacksmith", {
			providerAccountId: h.native,
			enabled: false,
			spentMicros: h.otherSpent,
		});
		const target =
			h.target === "unqualified" ? h.native : `${h.target}:${h.native}`;
		return selection(
			account([depot, other], {
				budgetPolicy: {
					...policy(),
					constraints: [
						{
							key: "provider.cost",
							workload: "ci",
							unit: "USD.micros",
							maximum: h.cap,
							target,
						},
					],
				},
			}),
		);
	},
);

const invalidAllocation = fc.record({
	field: fc.constantFrom(
		"negative price",
		"fractional price",
		"negative allowance",
		"unknown allowance",
	),
	reverse: fc.boolean(),
	rate: fc.integer({ min: 1, max: 18 }),
});
admissionLaw(
	"invalid-host-allocation",
	"An offer with invalid price or allowance evidence is ineligible, and an independent funded host still routes.",
	ciReadme,
	"Both providers have headroom and the same run duration. Only the allocation evidence is malformed.",
	invalidAllocation,
	{ field: "negative allowance", reverse: false, rate: 3 },
	(h) => reservation("funded", 2, 0, 2 * h.rate),
	(h) => {
		const bad = offer("invalid", "github", {
			freeMinutes:
				h.field === "negative allowance"
					? -1
					: h.field === "unknown allowance"
						? Number.NaN
						: 0,
			priceMicrosPerMinute:
				h.field === "negative price"
					? -1
					: h.field === "fractional price"
						? 1.5
						: 1,
		});
		const funded = offer("funded", "depot", { priceMicrosPerMinute: h.rate });
		return selection(account(h.reverse ? [funded, bad] : [bad, funded]));
	},
);

const inventoryPayerLaw = "one-owner-per-offer-payer";
oracleProperty({
	id: inventoryPayerLaw,
	owns: [
		"src/routing.ts#route",
		"src/provider-account.ts#ciPayerId",
		"src/provider-account.ts#hasCiPayer",
		"src/provider-account.ts#hasUniqueCiOfferPayers",
	],
	law: {
		statement:
			"Only a complete, unique payer inventory can fund a placement, regardless of offer order or eligibility.",
		authority:
			"packages/internal/ci/README.md, Routing: each provider account entitlement has one account/offer owner",
		limits:
			"The native account ID may contain colons and may match the ID of an account at another provider.",
	},
	histories: {
		arbitrary: fc.record({
			identity: fc.constantFrom(
				"same",
				"another provider",
				"another account",
				"absent",
				"whitespace",
				"unknown provider",
			),
			enabled: fc.boolean(),
			reverse: fc.boolean(),
			spent: fc.integer({ min: 3, max: 30 }),
		}),
		runs: 30,
		fixedSeeds: [67231],
		states: ["duplicate payer"],
		constructed: [
			{
				name: "last observation masks a charged payer",
				enters: ["duplicate payer"],
				build: (h) => ({
					...h,
					identity: "same",
					enabled: false,
					reverse: false,
				}),
			},
		],
	},
	reached: (h) => (h.identity === "same" ? ["duplicate payer"] : []),
	model: (h) =>
		h.identity === "another provider" || h.identity === "another account",
	driver(h, observe) {
		const primary = offer("primary", "depot", {
			providerAccountId: "dept:ci",
			spentMicros: h.spent,
		});
		const providers = new Map([
			["another provider", "github"],
			["unknown provider", "depot:dept"],
		]);
		const accounts = new Map([
			["absent", ""],
			["whitespace", "  "],
			["another account", "another"],
			["unknown provider", "ci"],
		]);
		const other = offer("other", providers.get(h.identity) ?? "depot", {
			providerAccountId: accounts.get(h.identity) ?? "dept:ci",
			enabled: h.enabled,
		});
		const offers = h.reverse ? [other, primary] : [primary, other];
		const budgetPolicy = {
			...policy(),
			constraints: [
				{
					key: "provider.cost",
					workload: "ci",
					unit: "USD.micros",
					target: "depot:dept:ci",
					maximum: h.identity === "same" ? 2 : h.spent + 2,
				},
			],
		};
		observe(
			"eligible",
			Boolean(
				route(account(offers, { budgetPolicy }), [], now, {
					providers: oracleProviders,
				}),
			),
		);
	},
	check: (_, trace, expected) =>
		differs("eligible", inventoryPayerLaw, trace[0]?.value, expected) ?? pass,
	calibrations: [
		{
			name: "use the last observation for duplicate payers",
			law: inventoryPayerLaw,
			history: { constructed: "last observation masks a charged payer" },
			corrupt: () => [{ checkpoint: "eligible", value: true }],
		},
	],
});

const controlFacts = {
	"ci.attempts": { unit: "count", value: 2 },
	"ci.queue.duration": { unit: "ms", value: 100 },
	"work.concurrent": { unit: "count", value: 1 },
	"work.duration": { unit: "ms", value: 120000 },
	"work.cost": { unit: "USD.micros", value: 2 },
} as const;
const controls = fc.record({
	metric: fc.constantFrom<keyof typeof controlFacts>(
		"ci.attempts",
		"ci.queue.duration",
		"work.concurrent",
		"work.duration",
		"work.cost",
	),
	margin: edge,
	hasQueueFacts: fc.boolean(),
	wrongUnit: fc.boolean(),
});
type ControlHistory = Generated<typeof controls>;
const controlLaw = "routing-controls";
oracleProperty({
	id: controlLaw,
	owns: ["src/routing.ts#route"],
	law: {
		statement:
			"For every applicable constraint, admission requires an available measurement in its unit, at or below its ceiling; otherwise the refusal identifies the failed offer and metric.",
		authority: "docs/design/shared-budget-policy.md, Extensible constraints",
		limits: "One constraint at a time, with one funded offer.",
	},
	histories: {
		arbitrary: controls,
		runs: 60,
		fixedSeeds: [410],
		states: ["missing metric"],
		constructed: [
			{
				name: "missing attempts",
				enters: ["missing metric"],
				build: (h): ControlHistory => ({
					...h,
					metric: "ci.attempts",
					wrongUnit: false,
					hasQueueFacts: false,
				}),
			},
		],
	},
	model: (h) => {
		const missing =
			h.wrongUnit || (h.metric.startsWith("ci.") && !h.hasQueueFacts);
		const reason = missing
			? "required metric is unavailable"
			: "projected metric exceeds its ceiling";
		return missing || h.margin < 0
			? {
					offer: null,
					refusals: [
						{
							code: missing
								? "budget.policy.unsupported-constraint"
								: "budget.policy.constraint",
							reason: `${reason}: ${h.metric}`,
							offerId: "spot",
						},
					],
				}
			: { offer: reservation("spot", 2, 0, 2), refusals: [] };
	},
	reached: (h) =>
		!h.hasQueueFacts && h.metric.startsWith("ci.") ? ["missing metric"] : [],
	driver: (h, observe) => {
		const fact = controlFacts[h.metric];
		const constraint = {
			key: h.metric,
			unit: h.wrongUnit ? "hours" : fact.unit,
			workload: "ci",
			maximum: fact.value + h.margin,
		};
		const a = account([offer("spot", "depot")], {
			budgetPolicy: { ...policy(), constraints: [constraint] },
		});
		const refusals: Array<{ code: string; reason: string; offerId: string }> =
			[];
		const options: Partial<CiRoutingOptions> = {
			onRefusal: (reason) => refusals.push(reason),
		};
		if (h.hasQueueFacts) {
			options.attempt = 2;
			options.queueDurationMs = 100;
		}
		const result = selection(a, [], options);
		observe("admission", { offer: result, refusals });
	},
	check: (_, trace, expected) =>
		differs("admission", controlLaw, trace[0]?.value, expected) ?? pass,
	calibrations: [
		{
			name: "silently skip constraint",
			law: controlLaw,
			history: { constructed: "missing attempts" },
			corrupt: () => [
				{
					checkpoint: "admission",
					value: { offer: reservation("spot", 2, 0, 2), refusals: [] },
				},
			],
		},
	],
});

const sandbox = fc.record({
	proxy: fc.boolean(),
	elapsed: edge,
	period: edge,
	allowance: fc.boolean(),
	active: fc.boolean(),
	completed: fc.boolean(),
	evidence: fc.boolean(),
	completionTime: edge,
	hostRate: fc.constantFrom(0, 2),
	hostCredit: fc.constantFrom(0, 1),
	pricing: fc.constantFrom("available", "missing", "invalid"),
	creationFee: fc.integer({ min: 1, max: 10 }),
});
type SandboxHistory = Generated<typeof sandbox>;

function sandboxInvoice(h: SandboxHistory) {
	const priorCompletion = h.completed && h.completionTime >= 0;
	const unknownUsage =
		h.allowance && !h.evidence && (priorCompletion || h.active);
	if (
		h.pricing !== "available" ||
		h.hostCredit ||
		(h.proxy && h.hostRate) ||
		unknownUsage ||
		h.elapsed < 0 ||
		h.period < 0
	)
		return null;
	const creations = h.proxy ? 2 : 1;
	const freeCreations = h.allowance
		? Math.min(creations, 2 - Number(h.active) - Number(priorCompletion))
		: 0;
	const paidMicros =
		6 +
		(creations - freeCreations) * h.creationFee +
		(h.proxy ? 3 : 0) +
		2 * h.hostRate;
	return {
		paidMicros,
		effectiveMarginalCost: paidMicros / 2,
		freeCreations,
		freeMinutes: 0,
	};
}
const sandboxLaw = "sandbox-reservation";
oracleProperty({
	id: sandboxLaw,
	work: { ratio: 1 },
	owns: ["src/routing.ts#route"],
	law: {
		statement:
			"For every sandbox reservation, trusted pricing and a funded window cover both VMs; only uncommitted resource credits offset the full quote, and the audit reports its cost per runner minute.",
		authority:
			"packages/internal/ci/README.md, sandbox evidence; packages/internal/ci/test/sandbox-pricing.test.ts",
		limits:
			"Varies creation credits with positive unit prices and a two-minute host.",
	},
	histories: {
		arbitrary: sandbox,
		runs: 60,
		fixedSeeds: [821],
		states: ["proxy funded", "incomplete usage"],
		constructed: [
			{
				name: "exact proxy boundary",
				enters: ["proxy funded"],
				build: (h): SandboxHistory => ({
					...h,
					proxy: true,
					elapsed: 0,
					period: 0,
					hostCredit: 0,
					hostRate: 0,
					pricing: "available",
					evidence: true,
					allowance: true,
				}),
			},
			{
				name: "uncertain allowances",
				enters: ["incomplete usage"],
				build: (h): SandboxHistory => ({
					...h,
					proxy: false,
					elapsed: 0,
					period: 0,
					hostCredit: 0,
					pricing: "available",
					allowance: true,
					active: true,
					evidence: false,
				}),
			},
			{
				name: "missing current settled allowance",
				enters: [],
				build: (h): SandboxHistory => ({
					...h,
					proxy: false,
					elapsed: 0,
					period: 0,
					hostCredit: 0,
					hostRate: 0,
					pricing: "available",
					allowance: true,
					active: false,
					completed: true,
					completionTime: 0,
					evidence: false,
				}),
			},
			{
				name: "proxy evidence expires before settlement",
				enters: [],
				build: (h): SandboxHistory => ({
					...h,
					proxy: true,
					elapsed: -1,
					period: 0,
					hostCredit: 0,
					hostRate: 0,
					pricing: "available",
					allowance: true,
					evidence: true,
				}),
			},
			{
				name: "settled creations still consume credit",
				enters: [],
				build: (h): SandboxHistory => ({
					...h,
					proxy: true,
					elapsed: 0,
					period: 0,
					hostRate: 0,
					hostCredit: 0,
					pricing: "available",
					allowance: true,
					active: true,
					completed: true,
					completionTime: 0,
					evidence: true,
				}),
			},
		],
	},
	model: sandboxInvoice,
	reached: (h, _, expected) => [
		...(h.proxy && expected ? ["proxy funded"] : []),
		...(h.allowance && h.active && !h.evidence ? ["incomplete usage"] : []),
	],
	driver: (h, observe) => {
		const duration = 120000 + (h.proxy ? 1000 : 0);
		const card = create(SandboxPricingSchema, {
			vcpus: 1,
			memoryMb: h.pricing === "invalid" ? 1 : 2048,
			cpuMicrosPerVcpuHour: 1,
			memoryMicrosPerGbHour: 1,
			creationMicros: h.creationFee,
			egressMicrosPerGb: 1,
			maxEgressBytes: 1,
			proxyMicrosPerGb: 1,
			proxyFixedMicros: 1,
			bootstrapFixedMicros: 1,
			networkHeadroomBytes: 1,
		});
		if (h.proxy)
			Object.assign(card, {
				proxyVmRequired: true,
				proxyVmVcpus: 1,
				proxyVmMemoryMb: 2048,
				proxyVmExtraMs: 1000,
				proxyVmNetworkBytes: 2,
				proxyVmNetworkHeadroomBytes: 1,
				region: "iad1",
				plan: "pro",
				proxyControlMaxCalls: 3,
				proxyControlCallMicros: 1,
			});
		const o = offer("sandbox", "vercel", {
			backend: "sandbox",
			freeMinutes: h.hostCredit,
			priceMicrosPerMinute: h.hostRate,
			validUntil: timestamp(duration + h.elapsed),
			sandboxPricing: h.pricing === "missing" ? undefined : card,
			sandboxAllowance: h.allowance
				? create(SandboxAllowanceSchema, { creations: 2 })
				: undefined,
		});
		const a = account([o], {
			budgetPolicy: {
				...policy(),
				periodKind: "fixed-window",
				periodStartsAtMs: nowMs - 1,
				periodEndsAtMs: nowMs + duration + h.period,
			},
		});
		const receipt = h.evidence
			? create(SandboxAllowanceSchema, { creations: 1 })
			: undefined;
		const leaseFields = {
			accountId: "ci",
			provider: "vercel",
			providerAccountId: "sandbox",
			offerId: "sandbox",
		};
		const leases = [
			...(h.active
				? [
						create(LeaseSchema, {
							...leaseFields,
							state: "running",
							sandboxReservedAllowance: receipt,
						}),
					]
				: []),
			...(h.completed
				? [
						create(LeaseSchema, {
							...leaseFields,
							state: "completed",
							sandboxUsedAllowance: receipt,
							usageCompletedAt: timestamp(h.completionTime),
						}),
					]
				: []),
		];
		try {
			const result = route(a, leases, now, { providers: oracleProviders });
			observe(
				"reservation",
				result
					? {
							paidMicros: result.paidMicros,
							effectiveMarginalCost: result.decision.data.candidates.find(
								(candidate) => candidate.provider === "sandbox",
							)?.effectiveMarginalCost,
							freeCreations: result.sandboxReservedAllowance?.creations,
							freeMinutes: result.freeMinutes,
						}
					: null,
			);
		} catch (error) {
			observe("reservation", { error: String(error) });
		}
	},
	check: (_, trace, expected) =>
		differs("reservation", sandboxLaw, trace[0]?.value, expected) ?? pass,
	calibrations: [
		{
			name: "discard sandbox quote",
			law: sandboxLaw,
			history: { constructed: "exact proxy boundary" },
			corrupt: () => [{ checkpoint: "reservation", value: null }],
		},
	],
});

const scope = fc.record({
	sameTenant: fc.boolean(),
	sameBudget: fc.boolean(),
	samePeriod: fc.boolean(),
	samePayer: fc.boolean(),
	active: fc.boolean(),
	retired: fc.boolean(),
	completeOffset: edge,
	accountOffset: edge,
	providerOffset: edge,
});
admissionLaw(
	"financial-scope",
	"For every reservation, provider headroom belongs to the native payer, while shared money belongs to the tenant, budget and period; completed charges count against each side until its own snapshot covers them.",
	"docs/design/shared-budget-policy.md, Account and payer identities",
	"Each ceiling fits the new charge exactly unless it also owes the previous one.",
	scope,
	{
		sameTenant: true,
		sameBudget: true,
		samePeriod: false,
		samePayer: false,
		active: true,
		retired: false,
		completeOffset: 0,
		accountOffset: 0,
		providerOffset: 0,
	},
	(h) => {
		const previousMoney =
			h.sameTenant &&
			h.sameBudget &&
			h.samePeriod &&
			(h.active || h.completeOffset >= h.accountOffset);
		const previousPayer =
			h.samePayer && (h.active || h.completeOffset >= h.providerOffset);
		return !h.retired && (previousMoney || previousPayer)
			? null
			: reservation("spot", 2, 0, 2);
	},
	(h) => {
		const o = offer("spot", "depot", {
			observedAt: timestamp(h.providerOffset - 2),
			budgetMicros: 2,
		});
		const a = account([o], {
			usageObservedAt: timestamp(h.accountOffset - 2),
			budgetPolicy: { ...policy(), limitMicros: 2 },
		});
		const previous = create(LeaseSchema, {
			accountId: "another-ci-account",
			budgetTenantId: h.sameTenant ? "tenant" : "other-tenant",
			budgetId: h.sameBudget ? "ci" : "other-budget",
			budgetPeriodId: h.samePeriod ? "period" : "other-period",
			provider: "depot",
			providerAccountId: h.samePayer ? "spot" : "other-payer",
			state: h.retired ? "cancelled" : h.active ? "running" : "completed",
			reservedPaidMicros: 1,
			paidMicros: 1,
			usageCompletedAt: timestamp(h.completeOffset - 2),
		});
		return selection(a, [previous]);
	},
);

const allowanceKinds = [
	"cpuVcpuMs",
	"memoryMbMs",
	"egressBytes",
	"creations",
	"proxyBytes",
	"proxySessions",
	"proxyControlCalls",
] as const;
const cost = fc.record({
	paid: fc.integer({ min: 0, max: 4 }),
	free: fc.integer({ min: 0, max: 3 }),
	kind: fc.constantFrom(...allowanceKinds),
	units: fc.integer({ min: 0, max: 3 }),
});
type Cost = Generated<typeof cost>;
const compareLaw = "repricing-order";
oracleProperty({
	id: compareLaw,
	owns: ["src/routing.ts#compareCiRoutingCandidates"],
	law: {
		statement:
			"For every pair of quotes, admission and repricing treat any usable host or sandbox allocation as credit, then compare the objective's remaining criteria.",
		authority:
			"docs/design/shared-budget-policy.md, 'The same objective reaches ranking and the relays’ pre-dispatch repricing.'",
		limits:
			"This comparator returns ordering only, prior to final dispatcher tie-breaking.",
	},
	histories: {
		arbitrary: fc.record({ objective, left: cost, right: cost }),
		runs: 80,
		fixedSeeds: [82],
		states: ["zero allowance"],
		constructed: [
			{
				name: "zero units and paid tie",
				enters: ["zero allowance"],
				build: (h) => ({
					...h,
					left: { ...h.left, free: 0, units: 0 },
					right: { ...h.right, free: 0, units: 1, paid: h.left.paid },
				}),
			},
		],
	},
	reached: (h) =>
		h.left.free === 0 && h.left.units === 0 ? ["zero allowance"] : [],
	model: (h) => {
		const key = (q: Cost) => {
			const usesCredit = q.free > 0 || q.units > 0;
			return h.objective === "min-cost"
				? q.paid * 2 - Number(usesCredit)
				: Number(!usesCredit) * 5 + q.paid;
		};
		return Math.sign(key(h.left) - key(h.right));
	},
	driver: (h, observe) => {
		const quoteFor = (q: Cost) => ({
			paidMicros: q.paid,
			freeMinutes: q.free,
			sandboxReservedAllowance: create(SandboxAllowanceSchema, {
				[q.kind]: q.units,
			}),
		});
		observe(
			"order",
			Math.sign(
				compareCiRoutingCandidates(
					quoteFor(h.left),
					quoteFor(h.right),
					h.objective,
				),
			),
		);
	},
	check: (_, trace, expected) =>
		differs("order", compareLaw, trace[0]?.value, expected) ?? pass,
	calibrations: [
		{
			name: "ignore free units on tie",
			law: compareLaw,
			history: { constructed: "zero units and paid tie" },
			corrupt: () => [{ checkpoint: "order", value: 0 }],
		},
	],
});

const refusals = [
	["clock", "budget.invalid-time", ""],
	["unsupported strategy", "budget.invalid-policy", ""],
	["objective mismatch", "budget.invalid-policy", ""],
	["other workload", "budget.invalid-policy", ""],
	["period not open", "budget.invalid-policy", ""],
	["period closed", "budget.invalid-policy", ""],
	["job crosses period", "budget.period-uncovered", "spot"],
	["missing provider", "budget.payer-unidentified", ""],
	["missing payer", "budget.payer-unidentified", ""],
	["duplicate offer payer", "budget.invalid-payer-inventory", ""],
	["strict admission", "budget.policy.native-bound", "spot"],
] as const;
type RefusalCase = (typeof refusals)[number][0];
const refusalLaw = "refused-route";
oracleProperty({
	id: refusalLaw,
	owns: ["src/routing.ts#route"],
	law: {
		statement:
			"For every uncertifiable admission, the router refuses with the applicable reason code, a description and the offer for offer-specific refusals.",
		authority:
			"packages/internal/ci/test/routing.test.ts and docs/design/shared-budget-policy.md, Extensible constraints",
		limits: "Only refusal classes with a structured diagnostic are asserted.",
	},
	histories: { enumerated: refusals.map(([fault]) => fault) },
	label: (fault) => fault,
	model: (fault) => {
		const entry = refusals.find(([name]) => name === fault);
		return {
			offer: null,
			refusals: [{ code: entry?.[1], offerId: entry?.[2], explained: true }],
		};
	},
	driver: (fault, observe) => {
		const o = offer("spot", "depot");
		const a = account([o]);
		let at = now;
		const leases: Lease[] = [];
		const window = (start: number, end: number) => ({
			...policy(),
			periodKind: "fixed-window",
			periodStartsAtMs: nowMs + start,
			periodEndsAtMs: nowMs + end,
		});
		const setFault = {
			clock: () => {
				at = "unavailable";
			},
			"unsupported strategy": () => {
				a.routingStrategy = "random";
			},
			"objective mismatch": () => {
				a.budgetPolicy = policy("min-cost");
				a.routingStrategy = "maximize-credits";
			},
			"other workload": () => {
				a.budgetPolicy = { ...policy(), workloads: ["hosting"] };
			},
			"period not open": () => {
				a.budgetPolicy = window(1, 200000);
			},
			"period closed": () => {
				a.budgetPolicy = window(-1000, 0);
			},
			"job crosses period": () => {
				a.budgetPolicy = window(-1, 119999);
			},
			"duplicate offer payer": () => {
				a.offers.push(offer("second", "depot", { providerAccountId: "spot" }));
			},
			"missing provider": () =>
				leases.push(
					create(LeaseSchema, {
						accountId: "ci",
						state: "running",
						providerAccountId: "spot",
					}),
				),
			"missing payer": () =>
				leases.push(
					create(LeaseSchema, {
						accountId: "ci",
						state: "completed",
						provider: "depot",
						usageCompletedAt: now,
					}),
				),
			"strict admission": () => {
				a.budgetPolicy = { ...policy(), enforcement: "strict" };
			},
		} satisfies Record<RefusalCase, () => void>;
		setFault[fault]();
		const diagnostics: Array<{
			code: string;
			offerId: string;
			explained: boolean;
		}> = [];
		try {
			const chosen = route(a, leases, at, {
				providers: oracleProviders,
				onRefusal: (r) =>
					diagnostics.push({
						code: r.code,
						offerId: r.offerId,
						explained: Boolean(r.reason?.trim()),
					}),
			});
			observe("refusal", {
				offer: chosen?.offer.id ?? null,
				refusals: diagnostics,
			});
		} catch (error) {
			observe("refusal", { error: String(error) });
		}
	},
	check: (_, trace, expected) =>
		differs("refusal", refusalLaw, trace[0]?.value, expected) ?? pass,
	calibrations: [
		{
			name: "drop refusal reason",
			law: refusalLaw,
			history: { enumerated: 0 },
			corrupt: () => [
				{ checkpoint: "refusal", value: { offer: null, refusals: [] } },
			],
		},
	],
});

const lookupLaw = "lease-offer-lookup";
oracleProperty({
	id: lookupLaw,
	owns: ["src/routing.ts#providerOffer"],
	law: {
		statement:
			"For every routed lease, looking up its pinned offer returns that exact configured offer. Removing the offer or changing its payer refuses the lookup.",
		authority:
			"packages/internal/ci/README.md, 'A job stays on its selected machine until it finishes'; packages/ci-gh-actions/src/hosted-relay.ts",
		limits:
			"Configuration can change after reservation. Lookup checks both the offer ID and its original payer.",
	},
	histories: {
		arbitrary: fc.record({
			selected: fc.constantFrom("a", "b", "c"),
			enabled: fc.boolean(),
			include: fc.boolean(),
			payer: fc.constantFrom(
				"same",
				"rebound",
				"missing",
				"different provider",
				"unregistered",
			),
			reverse: fc.boolean(),
		}),
		runs: 24,
		fixedSeeds: [410],
		states: ["missing offer"],
		constructed: [
			{
				name: "removed offer",
				enters: ["missing offer"],
				build: (h) => ({ ...h, include: false }),
			},
		],
	},
	model: (h) => (h.include && h.payer === "same" ? h.selected : null),
	reached: (h) => (h.include ? [] : ["missing offer"]),
	driver: (h, observe) => {
		const offers = ["a", "b", "c"]
			.filter((id) => h.include || id !== h.selected)
			.map((id) =>
				offer(id, h.payer === "unregistered" ? "unknown" : "depot", {
					enabled: h.enabled,
				}),
			);
		if (!h.include) {
			offers.push(offer("renamed", "depot", { providerAccountId: h.selected }));
		}
		const a = account(h.reverse ? offers.toReversed() : offers);
		try {
			const result = providerOffer(
				a,
				create(LeaseSchema, {
					offerId: h.selected,
					provider:
						h.payer === "different provider"
							? "github"
							: h.payer === "unregistered"
								? "unknown"
								: "depot",
					providerAccountId:
						h.payer === "missing"
							? ""
							: h.payer === "rebound"
								? "changed"
								: h.selected,
				}),
				oracleProviders,
			);
			observe("offer", result.id);
		} catch (error) {
			observe(
				"offer",
				error instanceof Error &&
					error.message === "lease offer missing from configuration"
					? null
					: String(error),
			);
		}
	},
	check: (_, trace, expected) =>
		differs("offer", lookupLaw, trace[0]?.value, expected) ?? pass,
	calibrations: [
		{
			name: "substitute an unrelated offer",
			law: lookupLaw,
			history: { constructed: "removed offer" },
			corrupt: () => [{ checkpoint: "offer", value: "other" }],
		},
	],
});

const resourceRank = fc.record({
	objective,
	charge: fc.integer({ min: 2, max: 18 }),
	credited: fc.boolean(),
});
admissionLaw(
	"sandbox-objective",
	"For every priced sandbox offer with a usable creation credit, maximize-credits considers it a credit-consuming offer and min-cost considers the entire remaining liability.",
	ciReadme,
	"An uncredited host competes with the sandbox at a strictly lower price.",
	resourceRank,
	{ objective: "maximize-credits", charge: 5, credited: true },
	(h) =>
		h.objective === "maximize-credits" && h.credited
			? reservation("sandbox", 2, 0, 6)
			: reservation("host", 2, 0, 2),
	(h) => {
		const card = create(SandboxPricingSchema, {
			vcpus: 1,
			memoryMb: 2048,
			cpuMicrosPerVcpuHour: 1,
			memoryMicrosPerGbHour: 1,
			creationMicros: h.charge,
			egressMicrosPerGb: 1,
			maxEgressBytes: 1,
			proxyMicrosPerGb: 1,
			proxyFixedMicros: 1,
			bootstrapFixedMicros: 1,
			networkHeadroomBytes: 1,
		});
		const priced = offer("sandbox", "vercel", {
			backend: "sandbox",
			sandboxPricing: card,
			priceMicrosPerMinute: 0,
			sandboxAllowance: create(SandboxAllowanceSchema, {
				creations: h.credited ? 1 : 0,
			}),
		});
		return selection(
			account([offer("host", "depot"), priced], {
				routingStrategy: h.objective,
			}),
		);
	},
);

const fallbackCases = [
	"capacity",
	"missing backend",
	"unknown backend",
	"Kubernetes offer claiming the box backend",
	"no evidence",
	"expired evidence",
	"provider cap",
	"incomplete sandbox card",
	"missing sandbox receipt",
	"unfunded proxy",
	"unfunded proxy period",
	"invalid sandbox card",
	"constraint",
	"clear",
] as const;
const fallbackLaw = "remaining-offer";
oracleProperty({
	id: fallbackLaw,
	owns: ["src/routing.ts#route"],
	law: {
		statement:
			"For each ineligible offer, every other eligible offer remains available in either ordering.",
		authority: ciReadme,
		limits:
			"The alternate provider is independently funded and its quote covers the window.",
	},
	histories: { enumerated: fallbackCases },
	model: (cause) => (cause === "clear" ? "primary" : "alternate"),
	driver: (cause, observe) => {
		const primary = offer("primary", "depot", {
			priceMicrosPerMinute: 0,
			concurrency: 1,
		});
		const alternate = offer("alternate", "blacksmith", {
			priceMicrosPerMinute: 2,
		});
		const a = account([primary, alternate]);
		const held = create(LeaseSchema, {
			accountId: "ci",
			provider: "depot",
			providerAccountId: "primary",
			state: "running",
		});
		const leases: Lease[] = [];
		switch (cause) {
			case "capacity":
				leases.push(held);
				break;
			case "missing backend":
				primary.backend = "";
				break;
			case "unknown backend":
				primary.backend = "unsupported";
				break;
			case "Kubernetes offer claiming the box backend":
				primary.provider = "kubernetes";
				primary.backend = "isolated-container";
				primary.runsOn = "hobo-isolated-worker";
				break;
			case "no evidence":
				primary.observedAt = "unknown";
				break;
			case "expired evidence":
				primary.validUntil = timestamp(-1);
				break;
			case "provider cap":
				primary.budgetMicros = 0;
				primary.priceMicrosPerMinute = 1;
				break;
			case "incomplete sandbox card":
				primary.backend = "sandbox";
				primary.provider = "vercel";
				break;
			case "missing sandbox receipt":
				primary.backend = "sandbox";
				primary.provider = held.provider = "vercel";
				primary.concurrency = 2;
				primary.sandboxPricing = create(SandboxPricingSchema);
				primary.sandboxAllowance = create(SandboxAllowanceSchema);
				leases.push(held);
				break;
			case "unfunded proxy":
				primary.backend = "sandbox";
				primary.provider = "vercel";
				primary.sandboxPricing = create(SandboxPricingSchema, {
					proxyVmRequired: true,
					proxyVmExtraMs: 1000,
				});
				primary.validUntil = timestamp(120000);
				break;
			case "unfunded proxy period":
				primary.backend = "sandbox";
				primary.provider = "vercel";
				primary.sandboxPricing = create(SandboxPricingSchema, {
					vcpus: 1,
					memoryMb: 2048,
					cpuMicrosPerVcpuHour: 1,
					memoryMicrosPerGbHour: 1,
					creationMicros: 1,
					egressMicrosPerGb: 1,
					maxEgressBytes: 1,
					proxyMicrosPerGb: 1,
					proxyFixedMicros: 1,
					bootstrapFixedMicros: 1,
					networkHeadroomBytes: 1,
					proxyVmRequired: true,
					proxyVmVcpus: 1,
					proxyVmMemoryMb: 2048,
					proxyVmExtraMs: 1,
					proxyVmNetworkBytes: 2,
					proxyVmNetworkHeadroomBytes: 1,
					plan: "pro",
					region: "iad1",
					proxyControlMaxCalls: 1,
					proxyControlCallMicros: 1,
				});
				a.budgetPolicy = {
					...policy(),
					periodKind: "fixed-window",
					periodStartsAtMs: nowMs - 1,
					periodEndsAtMs: nowMs + 120000,
				};
				break;
			case "invalid sandbox card":
				primary.backend = "sandbox";
				primary.provider = "vercel";
				primary.sandboxPricing = create(SandboxPricingSchema);
				break;
			case "constraint":
				a.budgetPolicy = {
					...policy(),
					constraints: [
						{
							key: "provider.cost",
							unit: "USD.micros",
							workload: "ci",
							target: "depot:primary",
							maximum: 0,
						},
					],
				};
				primary.priceMicrosPerMinute = 1;
				break;
			case "clear":
				break;
		}
		for (const ordered of [a.offers, a.offers.toReversed()]) {
			const chosen = selection({ ...a, offers: ordered }, leases);
			observe("offer", chosen && "id" in chosen ? chosen.id : chosen);
		}
	},
	check: (_, trace, expected) =>
		differs(
			"offer",
			fallbackLaw,
			trace.map((entry) => entry.value),
			[expected, expected],
		) ?? pass,
	calibrations: [
		{
			name: "queue all providers",
			law: fallbackLaw,
			history: { enumerated: 0 },
			corrupt: () => [
				{ checkpoint: "offer", value: null },
				{ checkpoint: "offer", value: null },
			],
		},
	],
});

const launchCases = [
	"covered",
	"payer evidence from the future",
	"account evidence from the future",
	"price expires early",
	"period ends exactly",
	"period expires early",
] as const;
const hostKinds = ["host-minute", "sandbox and proxy"] as const;
const launchLaw = "precise launch funding window";
oracleProperty({
	id: "precise-launch-funding",
	owns: ["src/routing.ts#route", "src/usage-time.ts#ciUsageCeilingMs"],
	law: {
		statement:
			"At launch, observations must already exist and the price and funded period must cover every instant through host shutdown, including the proxy's extra runtime.",
		authority: ciReadme,
		limits:
			"One funded offer with a two-minute host; the Sandbox proxy adds two milliseconds across a whole-second boundary.",
	},
	histories: {
		enumerated: hostKinds.flatMap((kind) =>
			launchCases.map((edge) => ({ kind, edge })),
		),
	},
	label: ({ kind, edge }) => `${kind}, ${edge}`,
	model: ({ edge }) => edge === "covered" || edge === "period ends exactly",
	driver({ kind, edge }, observe) {
		const subMs = edge === "period ends exactly" ? 0 : 5;
		const precise = (ms: number, ns: number) =>
			`${timestamp(ms).slice(0, -1)}${String(ns).padStart(6, "0")}Z`;
		const extraMs = kind === "sandbox and proxy" ? 2 : 0;
		const end = 999 + 120000 + extraMs;
		const o = offer("funded", kind === "host-minute" ? "depot" : "vercel", {
			priceMicrosPerMinute: 0,
			observedAt: precise(
				999,
				subMs + Number(edge === "payer evidence from the future"),
			),
			validUntil: precise(end, subMs - Number(edge === "price expires early")),
		});
		if (kind === "sandbox and proxy") {
			o.backend = "sandbox";
			o.sandboxPricing = create(SandboxPricingSchema, {
				vcpus: 1,
				memoryMb: 2048,
				cpuMicrosPerVcpuHour: 1,
				memoryMicrosPerGbHour: 1,
				creationMicros: 1,
				egressMicrosPerGb: 1,
				maxEgressBytes: 1,
				proxyMicrosPerGb: 1,
				proxyFixedMicros: 1,
				bootstrapFixedMicros: 1,
				networkHeadroomBytes: 1,
				proxyVmRequired: true,
				proxyVmVcpus: 1,
				proxyVmMemoryMb: 2048,
				proxyVmExtraMs: extraMs,
				proxyVmNetworkBytes: 2,
				proxyVmNetworkHeadroomBytes: 1,
				region: "iad1",
				plan: "pro",
				proxyControlMaxCalls: 3,
				proxyControlCallMicros: 1,
			});
		}
		const a = account([o], {
			usageObservedAt: precise(
				999,
				subMs + Number(edge === "account evidence from the future"),
			),
			budgetPolicy: {
				...policy(),
				periodKind: "fixed-window",
				periodStartsAtMs: nowMs,
				periodEndsAtMs:
					nowMs +
					end +
					Number(
						edge !== "period ends exactly" && edge !== "period expires early",
					),
			},
		});
		observe(
			"funding",
			!!route(a, [], precise(999, subMs), { providers: oracleProviders }),
		);
	},
	check(_h, t, expected) {
		return differs("funding", launchLaw, t[0]?.value, expected) ?? pass;
	},
	calibrations: [
		{
			name: "launch past the price deadline",
			law: launchLaw,
			history: { enumerated: 3 },
			corrupt: () => [{ checkpoint: "funding", value: true }],
		},
	],
});
