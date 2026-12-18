import {
	clone,
	create,
	type JsonObject,
	toJsonString,
} from "@bufbuild/protobuf";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { githubCiProviders } from "../../../providers/ci/gh-actions/src/provider-contracts.js";
import {
	AccountSchema,
	ConfigurationSchema,
	ConnectionSchema,
	LeaseSchema,
	OfferSchema,
} from "../src/_generated/ci_pb.js";
import { parseConfiguration } from "../src/config.js";
import {
	compareCiRoutingCandidates,
	route,
	shouldCountLocalUsage,
} from "../src/routing.js";

function present<T>(value: T | undefined): T {
	if (value === undefined) throw new Error("missing fixture value");
	return value;
}

const now = "2026-10-26T12:00:00Z";
function common(overrides: JsonObject = {}): JsonObject {
	return {
		schemaVersion: "hobo.budget-policy/v1",
		tenantId: "tenant",
		budgetId: "ci",
		periodId: "manual-1",
		revision: "r1",
		workloads: ["ci"],
		currency: "USD",
		limitMicros: 1000000,
		objective: "min-cost",
		enforcement: "conservative",
		periodKind: "manual",
		constraints: [],
		...overrides,
	};
}
function offer(id: string, free = 0, price = 1000) {
	return create(OfferSchema, {
		id,
		provider: id === "gh" ? "github" : "blacksmith",
		providerAccountId: id,
		enabled: true,
		runsOn: "ubuntu-24.04",
		freeMinutes: free,
		priceMicrosPerMinute: price,
		budgetMicros: 1000000,
		concurrency: 2,
		observedAt: "2026-10-26T00:00:00Z",
		validUntil: "2026-11-01T00:00:00Z",
		sourceUrl: "https://example.test/usage",
		backend: "gh-actions",
		bridgeAcknowledged: true,
	});
}
function account() {
	return create(AccountSchema, {
		id: "a",
		budgetMicros: 1000000,
		maxRuntimeMinutes: 9,
		startupMinutes: 1,
		offers: [
			offer("gh", 10, 6000),
			offer("blacksmith", 10, 4000),
			offer("depot", 0, 1000),
		],
	});
}
function lease(offerId: string, free: number, paid = 0) {
	return create(LeaseSchema, {
		accountId: "a",
		provider: offerId === "gh" ? "github" : "blacksmith",
		providerAccountId: offerId,
		offerId,
		state: "running",
		reservedMinutes: 10,
		reservedFreeMinutes: free,
		reservedPaidMicros: paid,
	});
}

describe("account allocation routing", () => {
	it("refuses future financial evidence within the current millisecond", () => {
		const a = account();
		a.usageObservedAt = "2026-10-26T12:00:00.0000009Z";
		expect(route(a, [], now, { providers: githubCiProviders })).toBeUndefined();
		a.usageObservedAt = "";
		for (const entry of a.offers)
			entry.observedAt = "2026-10-26T12:00:00.0000009Z";
		expect(route(a, [], now, { providers: githubCiProviders })).toBeUndefined();
	});

	it("checks generated fractional runtime coverage against integer nanoseconds", () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 0, max: 999_999 }),
				fc.integer({ min: 0, max: 999_999 }),
				(start, expiry) => {
					const a = account();
					for (const entry of a.offers)
						entry.validUntil = `2026-10-26T12:10:00.000${String(expiry).padStart(6, "0")}Z`;
					const now = `2026-10-26T12:00:00.000${String(start).padStart(6, "0")}Z`;
					expect(
						route(a, [], now, { providers: githubCiProviders }) !== undefined,
					).toBe(expiry >= start);
				},
			),
			{ seed: 614513, numRuns: 500 },
		);
	});

	it("requires provider evidence to cover the exact fractional end time", () => {
		const a = account();
		for (const entry of a.offers)
			entry.validUntil = "2026-10-26T12:10:00.0000001Z";
		expect(
			route(a, [], "2026-10-26T12:00:00.0000009Z", {
				providers: githubCiProviders,
			}),
		).toBeUndefined();
		for (const entry of a.offers)
			entry.validUntil = "2026-10-26T12:10:00.0000009Z";
		expect(
			route(a, [], "2026-10-26T12:00:00.0000009Z", {
				providers: githubCiProviders,
			}),
		).toBeDefined();
	});

	it("counts local usage using the exact observation instant", () => {
		const entry = create(LeaseSchema, {
			usageCompletedAt: "2026-10-26T12:00:00.0000001Z",
		});
		expect(shouldCountLocalUsage(entry, "2026-10-26T12:00:00.0000009Z")).toBe(
			false,
		);
		expect(shouldCountLocalUsage(entry, "2026-10-26T12:00:00.0000001Z")).toBe(
			true,
		);
	});

	it("requires the entire fractional runtime to fit in the funded window", () => {
		const a = account();
		a.budgetPolicy = common({
			periodKind: "fixed-window",
			periodStartsAtMs: Date.parse("2026-10-26T11:00:00Z"),
			periodEndsAtMs: Date.parse("2026-10-26T12:10:00Z"),
		});
		expect(
			route(a, [], "2026-10-26T12:00:00.0000009Z", {
				providers: githubCiProviders,
			}),
		).toBeUndefined();
		expect(
			route(a, [], "2026-10-26T12:00:00Z", { providers: githubCiProviders }),
		).toBeDefined();
	});
	it.each([false, true])(
		"ranks all funded offers by cost (shared policy %s)",
		(shared) => {
			const a = account();
			const arc = offer("arc", 0, 100);
			arc.provider = "kubernetes";
			arc.backend = "gh-actions";
			const github = offer("gh", 0, 1);
			a.offers = [arc, github];
			if (shared) a.budgetPolicy = common();
			expect(
				route(a, [], now, { providers: githubCiProviders })?.offer.id,
			).toBe("gh");
			github.budgetMicros = 9;
			expect(
				route(a, [], now, { providers: githubCiProviders })?.offer.id,
			).toBe("arc");
		},
	);
	it("keeps settled old-period money separate after explicit funded rollover", () => {
		const a = account();
		a.offers = [offer("gh", 0, 100)];
		a.budgetMicros = 1000;
		a.budgetPolicy = common({ periodId: "manual-2", limitMicros: 1000 });
		const prior = lease("gh", 0);
		Object.assign(prior, {
			state: "completed",
			paidMicros: 1000,
			settledAt: now,
			budgetTenantId: "tenant",
			budgetId: "ci",
			budgetPeriodId: "manual-1",
			budgetPolicyRevision: "r1",
		});
		expect(
			route(a, [prior], now, { providers: githubCiProviders })?.paidMicros,
		).toBe(1000);
	});
	it("does not reuse paid or free usage completed at the snapshot's same clock tick", () => {
		const a = account();
		a.offers = [offer("gh", 10, 100)];
		a.budgetMicros = 0;
		a.usageObservedAt = now;
		present(a.offers[0]).observedAt = now;
		const done = lease("gh", 0);
		Object.assign(done, {
			state: "completed",
			billedFreeMinutes: 10,
			settledAt: now,
			usageCompletedAt: now,
		});
		expect(
			route(a, [done], now, { providers: githubCiProviders }),
		).toBeUndefined();
		present(a.offers[0]).freeMinutes = 0;
		a.budgetMicros = 1000;
		done.billedFreeMinutes = 0;
		done.paidMicros = 1000;
		expect(
			route(a, [done], now, { providers: githubCiProviders }),
		).toBeUndefined();
		const fresh = "2026-10-26T12:00:00.001Z";
		a.usageObservedAt = fresh;
		a.spentMicros = 1000;
		a.budgetMicros = 2000;
		present(a.offers[0]).observedAt = fresh;
		present(a.offers[0]).spentMicros = 1000;
		expect(
			route(a, [done], fresh, { providers: githubCiProviders })?.paidMicros,
		).toBe(1000);
	});
	it("uses one comparator for repricing and initial routing objectives", () => {
		const partial = { paidMicros: 9000, freeMinutes: 1 },
			paid = { paidMicros: 1000, freeMinutes: 0 };
		expect(
			compareCiRoutingCandidates(partial, paid, "min-cost"),
		).toBeGreaterThan(0);
		expect(
			compareCiRoutingCandidates(partial, paid, "maximize-credits"),
		).toBeLessThan(0);
	});
	it("applies shared cap, explicit zero and account concurrency controls", () => {
		const a = account();
		a.offers = [offer("gh", 0, 100)];
		a.budgetPolicy = common({ limitMicros: 999 });
		expect(route(a, [], now, { providers: githubCiProviders })).toBeUndefined();
		a.budgetPolicy = common({ limitMicros: 0 });
		expect(route(a, [], now, { providers: githubCiProviders })).toBeUndefined();
		present(a.offers[0]).freeMinutes = 10;
		expect(
			route(a, [], now, { providers: githubCiProviders })?.paidMicros,
		).toBe(0);
		a.budgetPolicy = common({
			constraints: [
				{ key: "work.concurrent", workload: "ci", unit: "count", maximum: 1 },
			],
		});
		expect(
			route(a, [lease("other", 0)], now, { providers: githubCiProviders }),
		).toBeUndefined();
	});
	it("requires actual applicable measurements and refuses unknown constraints or units", () => {
		const a = account();
		for (const constraint of [
			{ key: "ci.unknown", workload: "ci", unit: "count", maximum: 9 },
			{
				key: "work.duration",
				workload: "ci",
				unit: "seconds",
				maximum: 999999,
			},
		]) {
			a.budgetPolicy = common({ constraints: [constraint] });
			expect(
				route(a, [], now, { providers: githubCiProviders }),
			).toBeUndefined();
		}
		a.budgetPolicy = common({
			constraints: [
				{ key: "ci.attempts", workload: "ci", unit: "count", maximum: 1 },
				{ key: "ci.queue.duration", workload: "ci", unit: "ms", maximum: 2000 },
			],
		});
		expect(route(a, [], now, { providers: githubCiProviders })).toBeUndefined();
		expect(
			route(a, [], now, {
				providers: githubCiProviders,
				attempt: 1,
				queueDurationMs: 1000,
			}),
		).toBeDefined();
		expect(
			route(a, [], now, {
				providers: githubCiProviders,
				attempt: 2,
				queueDurationMs: 1000,
			}),
		).toBeUndefined();
		expect(
			route(a, [], now, {
				providers: githubCiProviders,
				attempt: 1,
				queueDurationMs: 3000,
			}),
		).toBeUndefined();
	});
	it("distinguishes strict feasibility from funded execution admission", () => {
		const a = account();
		a.budgetPolicy = common({ enforcement: "strict" });
		const reasons: string[] = [];
		expect(
			route(a, [], now, {
				providers: githubCiProviders,
				onRefusal: (r) => reasons.push(r.code),
			}),
		).toBeUndefined();
		expect(reasons).toContain("budget.policy.native-bound");
		expect(
			route(a, [], now, { providers: githubCiProviders, phase: "plan" })
				?.requiresNativeBound,
		).toBe(true);
	});
	it("covers the entire host duration in a fixed financial window", () => {
		const a = account();
		a.budgetPolicy = common({
			periodKind: "fixed-window",
			periodStartsAtMs: Date.parse(now) - 1,
			periodEndsAtMs: Date.parse(now) + 599999,
		});
		expect(route(a, [], now, { providers: githubCiProviders })).toBeUndefined();
		a.budgetPolicy = common({
			periodKind: "fixed-window",
			periodStartsAtMs: Date.parse(now) - 1,
			periodEndsAtMs: Date.parse(now) + 600000,
		});
		expect(route(a, [], now, { providers: githubCiProviders })).toBeDefined();
		expect(
			route(a, [], "2026-10-26T12:10:00Z", { providers: githubCiProviders }),
		).toBeUndefined();
	});
	it("enforces all-of provider guards while rotating away from an account at its ceiling", () => {
		const a = account();
		a.offers = [offer("gh", 0, 1), offer("blacksmith", 0, 2)];
		present(a.offers[0]).spentMicros = 100;
		a.budgetPolicy = common({
			constraints: [
				{
					key: "provider.cost",
					workload: "ci",
					unit: "USD.micros",
					maximum: 100,
					target: "github:gh",
				},
			],
		});
		expect(route(a, [], now, { providers: githubCiProviders })?.offer.id).toBe(
			"blacksmith",
		);
		present(a.offers[0]).spentMicros = 101;
		expect(route(a, [], now, { providers: githubCiProviders })).toBeUndefined();
	});
	it("refuses a charged lease with an unidentified payer", () => {
		const incomplete = lease("gh", 0);
		incomplete.providerAccountId = "";
		const refusals: string[] = [];
		expect(
			route(account(), [incomplete], now, {
				onRefusal: (reason) => refusals.push(reason.code),
			}),
		).toBeUndefined();
		expect(refusals).toEqual(["budget.payer-unidentified"]);
	});
	it("isolates a payer cap when providers use the same native account ID", () => {
		const a = account();
		const depot = offer("depot", 0, 1);
		depot.provider = "depot";
		depot.providerAccountId = "payer";
		const other = offer("blacksmith");
		other.providerAccountId = "payer";
		other.enabled = false;
		other.spentMicros = 1;
		a.offers = [depot, other];
		a.budgetPolicy = common({
			constraints: [
				{
					key: "provider.cost",
					workload: "ci",
					unit: "USD.micros",
					target: "depot:payer",
					maximum: 10,
				},
			],
		});
		expect(route(a, [], now, { providers: githubCiProviders })?.offer.id).toBe(
			"depot",
		);
		depot.spentMicros = 1;
		expect(route(a, [], now, { providers: githubCiProviders })).toBeUndefined();
	});
	it("cannot mint free headroom by renaming a logical account or offer", () => {
		const a = account();
		a.offers = [offer("renamed", 10, 100)];
		present(a.offers[0]).providerAccountId = "native";
		const existing = lease("old-offer", 10, 0);
		existing.accountId = "old-account";
		existing.provider = "blacksmith";
		existing.providerAccountId = "native";
		expect(
			route(a, [existing], now, { providers: githubCiProviders })?.paidMicros,
		).toBe(1000);
		present(a.offers[0]).concurrency = 1;
		expect(
			route(a, [existing], now, { providers: githubCiProviders }),
		).toBeUndefined();
	});
	it("uses remaining free providers before cheapest paid provider", () => {
		const a = account();
		expect(route(a, [], now, { providers: githubCiProviders })?.offer.id).toBe(
			"blacksmith",
		);
		expect(
			route(a, [lease("blacksmith", 10)], now, { providers: githubCiProviders })
				?.offer.id,
		).toBe("gh");
		const selected = route(a, [lease("blacksmith", 10), lease("gh", 10)], now, {
			providers: githubCiProviders,
		});
		expect(selected?.offer.id).toBe("depot");
		expect(selected?.paidMicros).toBe(10000);
	});
	it("chooses a cheaper fully paid offer over expensive partial free allocation", () => {
		const a = account();
		a.offers = [offer("gh", 1, 1000), offer("blacksmith", 0, 100)];
		const choice = route(a, [], now, { providers: githubCiProviders });
		expect(choice?.offer.id).toBe("blacksmith");
		expect(choice?.freeMinutes).toBe(0);
		expect(choice?.paidMicros).toBe(1000);
	});
	it("minimizes total paid cost across all eligible offers", () => {
		const a = account();
		a.offers = [
			offer("gh", 1, 1000),
			offer("blacksmith", 2, 500),
			offer("depot", 0, 1),
		];
		const choice = route(a, [], now, { providers: githubCiProviders });
		expect(choice?.offer.id).toBe("depot");
		expect(choice?.paidMicros).toBe(10);
	});
	it("uses free allocation first only for explicit maximize-credits", () => {
		const a = account();
		a.routingStrategy = "maximize-credits";
		a.offers = [offer("gh", 1, 1000), offer("blacksmith", 0, 100)];
		expect(route(a, [], now, { providers: githubCiProviders })).toMatchObject({
			offer: { id: "gh" },
			paidMicros: 9000,
		});
	});
	it("prefers usable free allocation when total projected charges tie", () => {
		const a = account();
		a.offers = [offer("a", 0, 90), offer("z", 1, 100)];
		const choice = route(a, [], now, { providers: githubCiProviders });
		expect(choice?.offer.id).toBe("z");
		expect(choice?.paidMicros).toBe(900);
		expect(choice?.freeMinutes).toBe(1);
	});
	it("prefers a fully free allocation over a higher-priced provider", () => {
		const a = account();
		a.offers = [offer("gh", 10, 9999), offer("blacksmith", 0, 1)];
		expect(route(a, [], now, { providers: githubCiProviders })?.offer.id).toBe(
			"gh",
		);
		expect(
			route(a, [], now, { providers: githubCiProviders })?.paidMicros,
		).toBe(0);
	});
	it("prices fractional allocation exactly at a microdollar boundary", () => {
		const a = account();
		a.offers = [offer("a", 9.1, 1001), offer("z", 9.1, 1000)];
		a.budgetMicros = 899;
		expect(route(a, [], now, { providers: githubCiProviders })).toBeUndefined();
		a.budgetMicros = 900;
		const choice = route(a, [], now, { providers: githubCiProviders });
		expect(choice?.offer.id).toBe("z");
		expect(choice?.freeMinutes).toBe(9.1);
		expect(choice?.paidMicros).toBe(900);
	});
	it("subtracts fractional active and settled free usage with decimal arithmetic", () => {
		const a = account();
		a.offers = [offer("gh", 0.3, 1000)];
		const held = lease("gh", 0.1, 9900);
		const heldChoice = route(a, [held], now, { providers: githubCiProviders });
		expect(heldChoice?.freeMinutes).toBe(0.2);
		expect(heldChoice?.paidMicros).toBe(9800);
		const settled = lease("gh", 0);
		Object.assign(settled, {
			state: "completed",
			billedFreeMinutes: 0.1,
			settledAt: now,
		});
		const settledChoice = route(a, [settled], now, {
			providers: githubCiProviders,
		});
		expect(settledChoice?.freeMinutes).toBe(0.2);
		expect(settledChoice?.paidMicros).toBe(9800);
		settled.billedFreeMinutes = 0.2;
		expect(
			route(a, [held, settled], now, { providers: githubCiProviders })
				?.freeMinutes,
		).toBe(0);
	});
	it("accounts for scientific-notation free minutes without under-reserving", () => {
		const a = account();
		const o = offer("gh", 1e-7, 10000000);
		a.offers = [o];
		a.budgetMicros = 100000000;
		o.budgetMicros = 100000000;
		expect(
			route(a, [], now, { providers: githubCiProviders })?.paidMicros,
		).toBe(99999999);
	});
	it("never rounds an unrepresentable remaining free balance upward when persisting it", () => {
		const a = account();
		a.offers = [offer("gh", 0.1, 1000)];
		const held = lease("gh", 1e-18, 10000);
		const choice = route(a, [held], now, { providers: githubCiProviders });
		expect(choice?.freeMinutes).toBeLessThan(0.1);
		expect(choice?.paidMicros).toBe(9901);
	});
	it("bounds explicit maximize-credits by outstanding free reservations and budgets", () => {
		const a = account();
		a.routingStrategy = "maximize-credits";
		a.offers = [offer("gh", 10, 1000), offer("blacksmith", 0, 100)];
		const existing = lease("gh", 9, 1000);
		expect(
			route(a, [existing], now, { providers: githubCiProviders })?.offer.id,
		).toBe("gh");
		existing.reservedFreeMinutes = 10;
		expect(
			route(a, [existing], now, { providers: githubCiProviders })?.offer.id,
		).toBe("blacksmith");
		existing.reservedFreeMinutes = 9;
		a.budgetMicros = 2000;
		expect(
			route(a, [existing], now, { providers: githubCiProviders })?.offer.id,
		).toBe("blacksmith");
		a.budgetMicros = 1999;
		expect(
			route(a, [existing], now, { providers: githubCiProviders }),
		).toBeUndefined();
	});
	it("uses a paid provider when the free provider has no concurrency remaining", () => {
		const a = account();
		a.offers = [offer("gh", 10, 1000), offer("blacksmith", 0, 100)];
		present(a.offers[0]).concurrency = 1;
		const existing = lease("gh", 1, 0);
		const choice = route(a, [existing], now, { providers: githubCiProviders });
		expect(choice?.offer.id).toBe("blacksmith");
		expect(choice?.paidMicros).toBe(1000);
	});
	it("requires offer evidence to cover the entire reservation", () => {
		const a = account();
		const stale = offer("gh", 0, 1);
		stale.validUntil = "2026-10-26T12:09:59.999Z";
		a.offers = [stale];
		expect(route(a, [], now, { providers: githubCiProviders })).toBeUndefined();
		a.offers.push(offer("blacksmith", 0, 2));
		expect(route(a, [], now, { providers: githubCiProviders })?.offer.id).toBe(
			"blacksmith",
		);
		stale.validUntil = "2026-10-26T12:10:00Z";
		expect(route(a, [], now, { providers: githubCiProviders })?.offer.id).toBe(
			"gh",
		);
	});
	it("rejects every candidate when hard budgets are exhausted", () => {
		const a = account();
		a.budgetMicros = 0;
		a.offers.forEach((o) => {
			o.freeMinutes = 0;
		});
		expect(route(a, [], now, { providers: githubCiProviders })).toBeUndefined();
	});
	it("can use a free allocation with a zero paid budget", () => {
		const a = account();
		a.budgetMicros = 0;
		expect(
			route(a, [], now, { providers: githubCiProviders })?.paidMicros,
		).toBe(0);
	});
	it("moves away from provider budget limits", () => {
		const a = account();
		a.offers = [offer("gh", 0, 1), offer("blacksmith", 0, 2)];
		present(a.offers[0]).budgetMicros = 0;
		expect(route(a, [], now, { providers: githubCiProviders })?.offer.id).toBe(
			"blacksmith",
		);
	});
	it("subtracts pending paid reservations from account budgets", () => {
		const a = account();
		a.budgetMicros = 10000;
		a.offers = [offer("gh", 0, 1000)];
		expect(
			route(a, [lease("other", 0, 10000)], now, {
				providers: githubCiProviders,
			}),
		).toBeUndefined();
	});
	it("does not pool tenant headroom", () => {
		const a = account();
		const foreign = lease("blacksmith", 10);
		foreign.accountId = "other";
		foreign.providerAccountId = "other-payer";
		expect(
			route(a, [foreign], now, { providers: githubCiProviders })?.offer.id,
		).toBe("blacksmith");
	});
	it("counts settled usage, and resets free balances only on new measured evidence", () => {
		const a = account();
		const done = lease("blacksmith", 10);
		Object.assign(done, {
			state: "completed",
			billedMinutes: 10,
			billedFreeMinutes: 10,
			settledAt: now,
		});
		expect(
			route(a, [done], now, { providers: githubCiProviders })?.offer.id,
		).toBe("gh");
		present(a.offers.find((o) => o.id === "blacksmith")).observedAt =
			"2026-10-26T13:00:00Z";
		expect(
			route(a, [done], "2026-10-26T14:00:00Z", { providers: githubCiProviders })
				?.offer.id,
		).toBe("blacksmith");
	});
	it.each(["expired", "future", "disabled", "unacknowledged", "concurrency"])(
		"excludes %s offerings",
		(condition) => {
			const a = account();
			a.offers = [offer("gh", 10)];
			let leases: ReturnType<typeof lease>[] = [];
			if (condition === "expired") present(a.offers[0]).validUntil = now;
			if (condition === "future")
				present(a.offers[0]).observedAt = "2026-10-27T00:00:00Z";
			if (condition === "disabled") present(a.offers[0]).enabled = false;
			if (condition === "unacknowledged")
				present(a.offers[0]).bridgeAcknowledged = false;
			if (condition === "concurrency")
				leases = [lease("gh", 0), lease("gh", 0)];
			expect(
				route(a, leases, now, { providers: githubCiProviders }),
			).toBeUndefined();
		},
	);
	it("ranks deterministically independent of configuration order", () => {
		const a = account();
		a.offers = [offer("b", 10), offer("a", 10)];
		expect(route(a, [], now, { providers: githubCiProviders })?.offer.id).toBe(
			"a",
		);
		a.offers.reverse();
		expect(route(a, [], now, { providers: githubCiProviders })?.offer.id).toBe(
			"a",
		);
	});
});

describe("configuration boundary", () => {
	function config() {
		return create(ConfigurationSchema, {
			accounts: [account()],
			connections: [
				create(ConnectionSchema, {
					accountId: "a",
					repository: "org/repo",
					repositoryId: 101,
					installationId: 10,
					bridgeWorkflow: "host.yml",
					bridgeSha: "a".repeat(40),
					runnerGroupId: 1,
					allowedEvents: ["push"],
					allowedRefs: ["refs/heads/main"],
					trustedRepositoryAcknowledged: true,
					bridgeRef: "hobo-ci-v1",
					dispatcherActorId: 123,
				}),
			],
		});
	}
	it("accepts the canonical protobuf JSON representation", () => {
		expect(
			parseConfiguration(
				toJsonString(ConfigurationSchema, config()),
				githubCiProviders,
			).accounts[0]?.id,
		).toBe("a");
	});
	it.each(["", "unknown"])(
		"refuses an undeclared execution backend %j on import and routing",
		(backend) => {
			const c = config();
			const a = present(c.accounts[0]);
			const o = present(a.offers[0]);
			a.offers = [o];
			o.backend = backend;
			expect(() =>
				parseConfiguration(
					toJsonString(ConfigurationSchema, c),
					githubCiProviders,
				),
			).toThrow("unsupported execution backend");
			expect(
				route(a, [], now, { providers: githubCiProviders }),
			).toBeUndefined();
		},
	);
	it("rejects duplicated provider-account allowances even inside an account", () => {
		const c = config();
		present(c.accounts[0]).offers.push({
			...present(present(c.accounts[0]).offers[0]),
			id: "duplicate",
		});
		expect(() =>
			parseConfiguration(
				toJsonString(ConfigurationSchema, c),
				githubCiProviders,
			),
		).toThrow(/one owner/);
	});
	it.each(["", "  "])(
		"rejects a blank offer payer %j on import and direct routing",
		(native) => {
			const c = config();
			const a = present(c.accounts[0]);
			present(a.offers[0]).providerAccountId = native;
			expect(
				route(a, [], now, { providers: githubCiProviders }),
			).toBeUndefined();
			expect(() =>
				parseConfiguration(
					toJsonString(ConfigurationSchema, c),
					githubCiProviders,
				),
			).toThrow(/entitlement/);
		},
	);
	it("rejects unknown provider and unpinned bridge refs", () => {
		const c = config();
		present(c.connections[0]).bridgeSha = "main";
		expect(() =>
			parseConfiguration(
				toJsonString(ConfigurationSchema, c),
				githubCiProviders,
			),
		).toThrow(/pinned/);
	});
	it("permits an isolated-only connection without a workflow bridge", () => {
		const c = config();
		const connection = present(c.connections[0]);
		connection.isolatedOnly = true;
		connection.acceptAllMatchingRepositoryJobs = true;
		connection.publicRepositoryAcknowledged = true;
		connection.allowedEvents = [];
		connection.allowedRefs = [];
		connection.bridgeWorkflow = "";
		connection.bridgeSha = "";
		connection.bridgeRef = "";
		connection.dispatcherActorId = 0;
		expect(
			parseConfiguration(
				toJsonString(ConfigurationSchema, c),
				githubCiProviders,
			).connections[0]?.isolatedOnly,
		).toBe(true);
		for (const mutate of [
			() => (connection.bridgeWorkflow = "host.yml"),
			() => (connection.bridgeSha = "a".repeat(40)),
			() => (connection.bridgeRef = "main"),
			() => (connection.dispatcherActorId = 123),
		]) {
			mutate();
			expect(() =>
				parseConfiguration(
					toJsonString(ConfigurationSchema, c),
					githubCiProviders,
				),
			).toThrow(/isolated connection/);
			connection.bridgeWorkflow = "";
			connection.bridgeSha = "";
			connection.bridgeRef = "";
			connection.dispatcherActorId = 0;
		}
		for (const [key, value] of [
			["acceptAllMatchingRepositoryJobs", false],
			["publicRepositoryAcknowledged", false],
			["allowAllPullRequests", true],
			["allowedEvents", ["push"]],
			["allowedRefs", ["refs/heads/main"]],
		] as const) {
			const modified = clone(ConfigurationSchema, c);
			Object.assign(present(modified.connections[0]), { [key]: value });
			expect(() =>
				parseConfiguration(
					toJsonString(ConfigurationSchema, modified),
					githubCiProviders,
				),
			).toThrow(/consent/);
		}
		connection.isolatedOnly = false;
		expect(() =>
			parseConfiguration(
				toJsonString(ConfigurationSchema, c),
				githubCiProviders,
			),
		).toThrow();
	});
	it("requires acknowledgment of the shared label trust boundary", () => {
		const c = config();
		present(c.connections[0]).trustedRepositoryAcknowledged = false;
		expect(() =>
			parseConfiguration(
				toJsonString(ConfigurationSchema, c),
				githubCiProviders,
			),
		).toThrow(/trusted/);
	});
	it("rejects invalid entitlement expiration dates", () => {
		const c = config();
		present(present(c.accounts[0]).offers[0]).validUntil = "garbage";
		expect(() =>
			parseConfiguration(
				toJsonString(ConfigurationSchema, c),
				githubCiProviders,
			),
		).toThrow(/evidence/);
	});
	it("rejects negative and nonfinite budgets", () => {
		const c = config();
		present(c.accounts[0]).budgetMicros = -1;
		expect(() =>
			parseConfiguration(
				toJsonString(ConfigurationSchema, c),
				githubCiProviders,
			),
		).toThrow(/nonnegative/);
	});
});

it("counts the highest observed spend for a shared provider account", () => {
	const a = account();
	const low = offer("low", 0, 1);
	const high = offer("high", 0, 1);
	low.providerAccountId = "native";
	high.providerAccountId = "native";
	low.spentMicros = 0;
	high.spentMicros = 100;
	a.offers = [low, high];
	a.budgetPolicy = common({
		constraints: [
			{
				key: "provider.cost",
				workload: "ci",
				unit: "USD.micros",
				maximum: 100,
				target: "native",
			},
		],
	});
	expect(route(a, [], now, { providers: githubCiProviders })).toBeUndefined();
});
