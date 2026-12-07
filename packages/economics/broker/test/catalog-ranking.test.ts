import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { matchResource } from "../../../core/control-plane/src/planner/matching.js";
import { defineResource } from "../../../core/sdk/src/resource.js";
import { createBroker } from "../src/broker.js";
import type { BrokerCatalog, BrokerCatalogDefinition } from "../src/types.js";

const definition: BrokerCatalogDefinition = {
	id: "provider:service",
	providerId: "provider",
	port: "service",
	features: [],
	regions: ["region"],
	cost: { sku: "paid", unit: "hour", marginalPrice: "1" },
	satisfies: () => ({ kind: "full" }),
};
const catalog: BrokerCatalog = {
	catalogHash: "sha256:catalog",
	definitions: () => [definition],
};
const policies = {
	schemaVersion: "hobo.broker/v1",
	brokerId: "broker:test",
	placementPolicies: [
		{ id: "all", scopeKind: "bindle", objective: "min-cost" },
	],
	billing: {
		quota: "q",
		quotaUsed: 0,
		quotaLimit: 10,
		budgetUsd: 10,
		spendCapUsd: 10,
	},
	delivery: {
		reconcilerMode: "publisher",
		publisher: { target: "argo-cd", repository: "https://example.test/repo" },
		syncMode: "auto",
		prune: false,
	},
};
const request = {
	schemaVersion: "hobo.broker/v1",
	requestId: "req-1",
	scope: { bindleId: "bindle" },
	requirements: [{ resourceId: "api", port: "service", features: [] }],
	spendEstimateUsd: 0,
};
const common = {
	policies,
	catalog,
	stationId: "station:test",
	railHash: `sha256:${"a".repeat(64)}`,
};
function candidate(
	providerId: string,
	id: string,
	price: string,
	unit = "hour",
): BrokerCatalogDefinition {
	return {
		...definition,
		providerId,
		id,
		cost: { sku: id, unit, marginalPrice: price },
	};
}
function brokerFor(
	definitions: BrokerCatalogDefinition[],
	extraPolicies: Partial<typeof policies> = {},
) {
	return createBroker({
		...common,
		policies: { ...policies, ...extraPolicies },
		catalog: { catalogHash: "sha256:catalog", definitions: () => definitions },
		trustCallerEstimates: true,
	});
}

describe("broker catalog price ordering", () => {
	it("routes SDK declarations only when priced or verified-zero and prefers priced over unpriced in matchResource", async () => {
		const unknown = defineResource({
			type: "service",
			regions: ["region"],
			with: { providerId: "unknown" },
		});
		const unverifiedZero = defineResource({
			type: "service",
			regions: ["region"],
			with: {
				providerId: "zero",
				cost: { sku: "zero", unit: "hour", marginalPrice: "0" },
			},
		});
		for (const c of [unknown, unverifiedZero]) {
			expect(c.cost.pricingStatus).toBe("unknown");
			expect(
				(await brokerFor([c]).resolve(request)).rejection?.reasons[0]?.code,
			).toBe("catalog-price-unavailable");
		}
		const priced = defineResource({
			type: "service",
			regions: ["region"],
			with: {
				providerId: "paid",
				cost: { sku: "paid", unit: "hour", marginalPrice: "1" },
			},
		});
		const free = defineResource({
			type: "service",
			regions: ["region"],
			with: {
				providerId: "free",
				cost: {
					sku: "free",
					unit: "hour",
					marginalPrice: "0",
					pricingStatus: "verified-zero",
				},
			},
		});
		expect(priced.cost.pricingStatus).toBe("estimate");
		expect((await brokerFor([priced]).resolve(request)).outcome).toBe(
			"resolved",
		);
		expect((await brokerFor([free]).resolve(request)).outcome).toBe("resolved");
		const plan = matchResource(
			{
				name: "api",
				port: "service",
				require: [],
				prefer: [],
				negotiation: "require",
				deps: [],
				objective: "min-cost",
			},
			{
				catalogHash: "sha256:catalog",
				definitions: () => [unknown, priced],
				providers: () => ["unknown", "paid"],
			},
		);
		expect(plan.ok).toBe(true);
		if (plan.ok) {
			expect(plan.definition.providerId).toBe("paid");
			expect(plan.decision.rationale).toContain("unpriced-candidates");
		}
	});

	it.each([
		[
			"explicit unknown with placeholder",
			[
				{
					...candidate("u", "u", "0"),
					cost: {
						sku: "u",
						unit: "hour",
						marginalPrice: "0",
						pricingStatus: "unknown" as const,
					},
				},
				candidate("paid", "paid", "1"),
			],
			"catalog-price-unavailable",
		],
		[
			"zero missing status",
			[candidate("z", "z", "0")],
			"catalog-price-unavailable",
		],
		[
			"zero estimate status",
			[
				{
					...candidate("z", "z", "0"),
					cost: {
						sku: "z",
						unit: "hour",
						marginalPrice: "0",
						pricingStatus: "estimate" as const,
					},
				},
			],
			"catalog-price-unavailable",
		],
		[
			"nonzero verified-zero",
			[
				{
					...candidate("z", "z", "1"),
					cost: {
						sku: "z",
						unit: "hour",
						marginalPrice: "1",
						pricingStatus: "verified-zero" as const,
					},
				},
			],
			"catalog-price-invalid",
		],
		[
			"unknown unit",
			[candidate("a", "a", "1", "unknown")],
			"catalog-price-unavailable",
		],
		[
			"oversized decimal",
			[candidate("a", "a", `0.${"1".repeat(127)}`)],
			"catalog-price-invalid",
		],
		[
			"bad price string",
			[candidate("a", "a", "0garbage"), candidate("z", "z", "1")],
			"catalog-price-invalid",
		],
		[
			"negative price",
			[candidate("a", "a", "-1"), candidate("z", "z", "1")],
			"catalog-price-invalid",
		],
		[
			"empty price",
			[candidate("a", "a", ""), candidate("z", "z", "1")],
			"catalog-price-invalid",
		],
		[
			"Infinity price",
			[candidate("a", "a", "Infinity"), candidate("z", "z", "1")],
			"catalog-price-invalid",
		],
		[
			"incomparable units",
			[
				candidate("a", "a", "1", "hour"),
				candidate("z", "z", "0.01", "request"),
			],
			"catalog-price-incomparable",
		],
		[
			"duplicate definitions",
			[candidate("provider", "same", "1"), candidate("provider", "same", "2")],
			"catalog-definition-conflict",
		],
		[
			"missing provider",
			[candidate("", "bad", "1")],
			"catalog-definition-invalid",
		],
		[
			"blank provider",
			[candidate(" ", "bad", "1")],
			"catalog-definition-invalid",
		],
		[
			"missing sku",
			[
				{
					...candidate("a", "bad", "1"),
					cost: { sku: "", unit: "hour", marginalPrice: "1" },
				},
			],
			"catalog-definition-invalid",
		],
		[
			"throwing satisfies",
			[
				{
					...candidate("a", "bad", "1"),
					satisfies: () => {
						throw new Error("broken");
					},
				},
			],
			"catalog-definition-invalid",
		],
	] as const)("refuses %s with %s", async (_label, defs, code) => {
		const res = await brokerFor([...defs]).resolve(request);
		expect(res.outcome).toBe("rejected");
		expect(res.rejection?.reasons[0]?.code).toBe(code);
	});

	it("rejects unrecognized status, post-comparison mutations, and respects exact decimals, ties, and pinning", async () => {
		const zero = candidate("zero", "zero", "0");
		zero.cost.pricingStatus = "verified-zero";
		expect((await brokerFor([zero]).resolve(request)).outcome).toBe("resolved");

		const badStatus = candidate("a", "a", "1");
		Object.assign(badStatus.cost, { pricingStatus: "unexpected" });
		expect(
			(await brokerFor([badStatus]).resolve(request)).rejection?.reasons[0]
				?.code,
		).toBe("catalog-price-invalid");

		let sReads = 0;
		expect(
			(
				await brokerFor([
					{
						...candidate("a", "a", "1"),
						cost: {
							sku: "a",
							unit: "hour",
							marginalPrice: "1",
							get pricingStatus() {
								return ++sReads === 1
									? ("estimate" as const)
									: ("unknown" as const);
							},
						},
					},
				]).resolve(request)
			).rejection?.reasons[0]?.code,
		).toBe("catalog-definition-invalid");

		const exp = {
			...candidate("a", "exp", "2"),
			cost: {
				...candidate("a", "exp", "2").cost,
				pricingStatus: "estimate" as const,
			},
		};
		const chp = {
			...candidate("b", "chp", "1"),
			cost: {
				sku: "chp",
				unit: "hour",
				marginalPrice: "1",
				get pricingStatus() {
					exp.cost.pricingStatus = "unknown";
					return "estimate" as const;
				},
			},
		};
		expect(
			(await brokerFor([exp, chp]).resolve(request)).rejection?.reasons[0]
				?.code,
		).toBe("catalog-definition-invalid");

		for (const nextRegions of [[], ["other"]]) {
			let rReads = 0;
			expect(
				(
					await brokerFor([
						{
							...candidate("a", "a", "1"),
							get regions() {
								return ++rReads === 1 ? ["region"] : nextRegions;
							},
						},
					]).resolve(request)
				).rejection?.reasons[0]?.code,
			).toBe("catalog-definition-invalid");
		}
		let pReads = 0;
		expect(
			(
				await brokerFor([
					{
						...candidate("a", "a", "1"),
						cost: {
							sku: "a",
							unit: "hour",
							get marginalPrice() {
								return ++pReads === 1 ? "1" : "0";
							},
						},
					},
				]).resolve(request)
			).rejection?.reasons[0]?.code,
		).toBe("catalog-definition-invalid");

		expect(
			(
				await brokerFor([
					candidate("a", "a", "0.10000000000000001"),
					candidate("z", "z", "0.10000000000000000"),
				]).resolve(request)
			).receipt?.placements[0]?.providerId,
		).toBe("z");
		const a = candidate("provider", "a", "1.00");
		const z = candidate("provider", "z", "1.0");
		for (const defs of [
			[z, a],
			[a, z],
		])
			expect(
				(await brokerFor(defs).resolve(request)).receipt?.placements[0]
					?.definitionId,
			).toBe("a");
		expect(
			(
				await brokerFor([
					candidate("a", "a-id", "1"),
					candidate("Z", "z-id", "1"),
				]).resolve(request)
			).receipt?.placements[0]?.providerId,
		).toBe("Z");

		const pinned = brokerFor(
			[
				candidate("chosen", "chosen", "1", "hour"),
				{
					...candidate("other", "other", "0.01", "request"),
					satisfies: () => {
						throw new Error("unrelated");
					},
				},
			],
			{
				placementPolicies: [
					{
						id: "pin",
						scopeKind: "bindle",
						objective: "pinned",
						pinnedProviderId: "chosen",
					},
				],
			},
		);
		expect(
			(await pinned.resolve(request)).receipt?.placements[0]?.providerId,
		).toBe("chosen");
	});

	it("matches an integer reference across generated high-precision prices and permutations", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.array(fc.bigInt({ min: 0n, max: 99999999999999999999n }), {
					minLength: 1,
					maxLength: 7,
				}),
				async (prices) => {
					const definitions = prices.map((price, index) => {
						const result = candidate(
							`p-${String(index).padStart(2, "0")}`,
							`d-${index}`,
							`0.${price.toString().padStart(20, "0")}`,
						);
						if (price === 0n) result.cost.pricingStatus = "verified-zero";
						return result;
					});
					let best = 0;
					let minimum = prices[0];
					if (minimum === undefined) throw new Error("expected a candidate");
					for (const [index, price] of prices.entries()) {
						if (price < minimum) {
							minimum = price;
							best = index;
						}
					}
					const expected = definitions[best];
					if (!expected) throw new Error("expected a winner");
					for (const ordered of [definitions, [...definitions].reverse()]) {
						const result = await brokerFor(ordered).resolve(request);
						expect(result.outcome).toBe("resolved");
						expect(result.receipt?.placements[0]?.providerId).toBe(
							expected.providerId,
						);
					}
				},
			),
			{ seed: 614519, numRuns: 300 },
		);
	});
});
