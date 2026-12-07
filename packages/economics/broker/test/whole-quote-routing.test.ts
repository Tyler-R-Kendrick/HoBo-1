import { create } from "@bufbuild/protobuf";
import {
	QuoteVectorSchema,
	quoteHashOf,
	RATING_ALGORITHM_VERSION,
} from "@hobo/economics-pricing";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { createBroker, type HoboBrokerDeps } from "../src/broker.js";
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
function quote(amount: string) {
	const value = create(QuoteVectorSchema, {
		schema: "hobo.pricing.quote/v1",
		ratingAlgorithmVersion: RATING_ALGORITHM_VERSION,
		incremental: { billed: { decimal: amount, currency: "USD" } },
		eligibility: { eligible: true },
	});
	value.quoteHash = quoteHashOf(value);
	return value;
}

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
		cost: {
			sku: id,
			unit,
			marginalPrice: price,
			pricingStatus: Number(price) === 0 ? "verified-zero" : "estimate",
		},
	};
}
describe("whole-request quote routing", () => {
	it("chooses the cheapest attested whole-request quote rather than the cheapest marginal price", async () => {
		const definitions = [
			candidate("a", "a", "0.01"),
			candidate("z", "z", "0.02"),
		];
		const billed: number[] = [];
		const broker = createBroker({
			...common,
			catalog: {
				catalogHash: "sha256:catalog",
				definitions: () => definitions,
			},
			pricingAuthority: {
				quote: (context) =>
					quote(context.placements[0].providerId === "a" ? "9" : "2"),
				attest: (_context, offered) => ({
					liabilityBoundUsd: offered.incremental?.billed?.decimal ?? "0",
				}),
			},
			billingPlane: {
				authorize: (input) => {
					billed.push(input.spendEstimateUsd);
					return { ok: true, reasons: [], reservationCreated: true };
				},
			},
		});
		const result = await broker.resolve(request);
		expect(result.receipt?.placements[0]?.providerId).toBe("z");
		expect(billed).toEqual([2]);
	});

	const defs = [candidate("a", "a", "0.01"), candidate("z", "z", "0.02")];
	const defsCat = (d = defs) => ({
		catalogHash: "sha256:catalog",
		definitions: () => d,
	});
	type AttestArgs = Parameters<
		NonNullable<HoboBrokerDeps["pricingAuthority"]>["attest"]
	>;
	const attestBilled = (_c: AttestArgs[0], o: AttestArgs[1]) => ({
		liabilityBoundUsd: o.incremental?.billed?.decimal ?? "0",
	});
	const denyBilling = () =>
		vi.fn(() => ({ ok: true, reasons: [], reservationCreated: true }));

	it("selects cheapest eligible quote and rejects unavailable, ineligible, over-limit, or duplicate resources", async () => {
		for (const [d, quoteFn] of [
			[
				defs,
				(c: { placements: { providerId: string }[] }) =>
					quote(c.placements[0].providerId === "a" ? "11" : "2"),
			],
			[
				[
					candidate("a", "a", "0.01", "hour"),
					candidate("z", "z", "0.02", "request"),
				],
				(c: { placements: { providerId: string }[] }) =>
					quote(c.placements[0].providerId === "a" ? "9" : "2"),
			],
		] as const) {
			const res = await createBroker({
				...common,
				catalog: defsCat([...d]),
				pricingAuthority: { quote: quoteFn, attest: attestBilled },
			}).resolve(request);
			expect([res.outcome, res.receipt?.placements[0]?.providerId]).toEqual([
				"resolved",
				"z",
			]);
		}

		for (const quoteFn of [
			(c: { placements: { providerId: string }[] }) =>
				c.placements[0].providerId === "a" ? quote("1") : undefined,
			(c: { placements: { providerId: string }[] }) => {
				const q = quote("1");
				if (c.placements[0].providerId === "z") {
					if (!q.eligibility) throw new Error("missing eligibility");
					q.eligibility.eligible = false;
					q.quoteHash = quoteHashOf(q);
				}
				return q;
			},
		]) {
			const billing = denyBilling();
			const res = await createBroker({
				...common,
				catalog: defsCat(),
				pricingAuthority: {
					quote: quoteFn,
					attest: () => ({ liabilityBoundUsd: "1" }),
				},
				billingPlane: { authorize: billing },
			}).resolve(request);
			expect(res.outcome).toBe("rejected");
			expect(billing).not.toHaveBeenCalled();
		}
		expect(
			(
				await createBroker({
					...common,
					catalog: defsCat(),
					pricingAuthority: {
						quote: (c) =>
							c.placements[0].providerId === "a" ? quote("1") : undefined,
						attest: () => ({ liabilityBoundUsd: "1" }),
					},
					billingPlane: { authorize: denyBilling() },
				}).resolve(request)
			).rejection?.reasons[0]?.code,
		).toBe("quote-authority-unavailable");

		const pricing = vi.fn(() => quote("1"));
		const bounded = createBroker({
			...common,
			catalog: defsCat(),
			pricingAuthority: {
				quote: pricing,
				attest: () => ({ liabilityBoundUsd: "1" }),
			},
		});
		const mkReqs = (n: number) =>
			Array.from({ length: n }, (_, i) => ({
				resourceId: `r${i}`,
				port: "service",
				features: [],
			}));
		expect(
			(await bounded.resolve({ ...request, requirements: mkReqs(9) })).rejection
				?.reasons[0]?.code,
		).toBe("quote-search-limit");
		await expect(
			bounded.resolve({
				...request,
				requirements: [
					{ resourceId: "same", port: "service" },
					{ resourceId: "same", port: "service" },
				],
			}),
		).rejects.toThrow(/duplicate-resource-id/u);
		expect(pricing).not.toHaveBeenCalled();
		expect(
			(await bounded.resolve({ ...request, requirements: mkReqs(7) })).outcome,
		).toBe("resolved");
		expect(pricing).toHaveBeenCalledTimes(128);

		const regional = createBroker({
			...common,
			catalog: defsCat([
				{ ...candidate("a", "a", "1"), regions: ["region", "cheap-region"] },
			]),
			pricingAuthority: {
				quote: (c) => quote(c.placements[0].region === "region" ? "9" : "2"),
				attest: attestBilled,
			},
		});
		expect(
			(await regional.resolve(request)).receipt?.placements[0]?.region,
		).toBe("cheap-region");

		const joint = createBroker({
			...common,
			catalog: defsCat(),
			pricingAuthority: {
				quote: (c) =>
					quote(c.placements.every((e) => e.providerId === "z") ? "1" : "9"),
				attest: attestBilled,
			},
		});
		expect(
			(
				await joint.resolve({
					...request,
					requirements: [
						{ resourceId: "one", port: "service" },
						{ resourceId: "two", port: "service" },
					],
				})
			).receipt?.placements.map((e) => e.providerId),
		).toEqual(["z", "z"]);
	});

	it("chooses the lowest statically affordable attested total in generated candidate sets", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.array(
					fc.record({
						price: fc.integer({ min: 0, max: 15 }),
						extra: fc.integer({ min: 0, max: 6 }),
					}),
					{ minLength: 1, maxLength: 6 },
				),
				async (rows) => {
					const definitions = rows.map((_, i) =>
						candidate(`p-${i}`, `d-${i}`, `0.${String(i).padStart(2, "0")}`),
					);
					const billing = vi.fn((input) => ({
						ok: true,
						reasons: [],
						reservationCreated: true,
						amount: input.spendEstimateUsd,
					}));
					const pricing = vi.fn((c) =>
						quote(
							String(rows[Number(c.placements[0].providerId.slice(2))].price),
						),
					);
					const broker = createBroker({
						...common,
						catalog: defsCat(definitions),
						pricingAuthority: {
							quote: pricing,
							attest: (c) => {
								const row = rows[Number(c.placements[0].providerId.slice(2))];
								return { liabilityBoundUsd: String(row.price + row.extra) };
							},
						},
						billingPlane: { authorize: billing },
					});
					const result = await broker.resolve(request);
					const eligible = rows
						.map((r, index) => ({ ...r, index }))
						.filter((r) => r.price + r.extra <= 10)
						.sort((a, b) => a.price - b.price || a.index - b.index);
					if (!eligible.length) {
						expect(result.outcome).toBe("rejected");
						expect(billing).not.toHaveBeenCalled();
					} else {
						expect(result.outcome).toBe("resolved");
						expect(result.receipt?.placements[0]?.providerId).toBe(
							`p-${eligible[0].index}`,
						);
						expect(billing.mock.calls[0]?.[0].spendEstimateUsd).toBe(
							eligible[0].price + eligible[0].extra,
						);
					}
					expect(pricing).toHaveBeenCalledTimes(rows.length);
				},
			),
			{ seed: 614520, numRuns: 180 },
		);
	});

	it("tries another quoted plan when existing holds make the cheapest unaffordable", async () => {
		const broker = createBroker({
			...common,
			catalog: defsCat(),
			pricingAuthority: {
				quote: (c) =>
					quote(
						c.request.requestId === "prior"
							? "0"
							: c.placements[0].providerId === "a"
								? "1"
								: "2",
					),
				attest: (c) => ({
					liabilityBoundUsd:
						c.request.requestId === "prior"
							? "8"
							: c.placements[0].providerId === "a"
								? "3"
								: "2",
				}),
			},
		});
		expect(
			(await broker.resolve({ ...request, requestId: "prior" })).outcome,
		).toBe("resolved");
		const result = await broker.resolve({ ...request, requestId: "next" });
		expect([
			result.outcome,
			result.receipt?.placements[0]?.providerId,
			result.receipt?.authorizedUsd,
		]).toEqual(["resolved", "z", 2]);
		expect(
			result.events.find((e) => e.type === "broker.CandidateUnaffordable")
				?.data,
		).toMatchObject({
			authorizedUsd: 3,
			quoteHash: expect.stringMatching(/^sha256:/u),
			bindingDigest: expect.stringMatching(/^sha256:/u),
		});
	});

	it("handles ambiguous billing denials, empty reasons, policy gates, and stale catalogs", async () => {
		const deniedReason = {
			plane: "billing" as const,
			code: "budget-exceeded",
			message: "denied",
		};
		for (const denial of [
			{ ok: false, reasons: [deniedReason] },
			{
				ok: false,
				reasons: [deniedReason],
				noReservationCreated: true as const,
				reservationCreated: true,
			},
			{
				ok: false,
				reasons: [
					{
						plane: "billing" as const,
						code: "metering-evidence-incomplete",
						message: "unknown",
					},
				],
				noReservationCreated: true as const,
			},
		]) {
			const billing = vi.fn(() => denial);
			const b = createBroker({
				...common,
				catalog: defsCat(),
				pricingAuthority: {
					quote: (c) => quote(c.placements[0].providerId === "a" ? "1" : "2"),
					attest: attestBilled,
				},
				billingPlane: { authorize: billing },
			});
			expect((await b.resolve(request)).outcome).toBe("rejected");
			expect(billing).toHaveBeenCalledTimes(1);
		}
		expect(
			(
				await createBroker({
					...common,
					pricingAuthority: {
						quote: () => quote("1"),
						attest: () => ({ liabilityBoundUsd: "1" }),
					},
					billingPlane: { authorize: () => ({ ok: false, reasons: [] }) },
				}).resolve(request)
			).rejection?.reasons[0]?.code,
		).toBe("billing-denied");

		const cat1 = { catalogHash: "sha256:catalog", definitions: () => defs };
		const b1 = vi.fn(() => {
			cat1.catalogHash = "sha256:changed";
			return {
				ok: false,
				reasons: [deniedReason],
				noReservationCreated: true as const,
			};
		});
		const stale1 = await createBroker({
			...common,
			catalog: cat1,
			pricingAuthority: {
				quote: (c) => quote(c.placements[0].providerId === "a" ? "1" : "2"),
				attest: attestBilled,
			},
			billingPlane: { authorize: b1 },
		}).resolve(request);
		expect(stale1.rejection?.reasons[0]?.code).toBe("catalog-snapshot-stale");
		expect(b1).toHaveBeenCalledTimes(1);

		const cat2 = {
			catalogHash: "sha256:catalog",
			definitions: () => [
				{
					...candidate("a", "a", "1"),
					satisfies: () => {
						cat2.catalogHash = "sha256:changed";
						return { kind: "full" as const };
					},
				},
			],
		};
		const p2 = vi.fn(() => quote("1"));
		const stale2 = await createBroker({
			...common,
			catalog: cat2,
			pricingAuthority: {
				quote: p2,
				attest: () => ({ liabilityBoundUsd: "1" }),
			},
		}).resolve(request);
		expect(stale2.rejection?.reasons[0]?.code).toBe("catalog-snapshot-stale");
		expect(p2).not.toHaveBeenCalled();

		const billing = denyBilling();
		const gate = vi.fn(() => ({
			effect: "require-approval" as const,
			reasons: [],
			events: [],
		}));
		expect(
			(
				await createBroker({
					...common,
					catalog: defsCat(),
					pricingAuthority: {
						quote: () => quote("1"),
						attest: () => ({ liabilityBoundUsd: "1" }),
					},
					gatePlane: { evaluate: gate },
					billingPlane: { authorize: billing },
				}).resolve(request)
			).outcome,
		).toBe("rejected");
		expect(gate).toHaveBeenCalledTimes(1);
		expect(billing).not.toHaveBeenCalled();
	});

	it("finds the lowest quoted plan that fits generated existing holds", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.integer({ min: 0, max: 10 }),
				fc.array(
					fc.record({
						price: fc.integer({ min: 0, max: 10 }),
						extra: fc.integer({ min: 0, max: 6 }),
					}),
					{ minLength: 1, maxLength: 5 },
				),
				async (held, rows) => {
					const definitions = rows.map((_, i) =>
						candidate(`p-${i}`, `d-${i}`, `0.${String(i).padStart(2, "0")}`),
					);
					const rowFor = (id: string) => {
						const row = rows[Number(id.slice(2))];
						if (!row) throw new Error("missing candidate");
						return row;
					};
					const broker = createBroker({
						...common,
						catalog: defsCat(definitions),
						pricingAuthority: {
							quote: (c) =>
								quote(
									c.request.requestId === "prior"
										? "0"
										: String(rowFor(c.placements[0].providerId).price),
								),
							attest: (c) => ({
								liabilityBoundUsd: String(
									c.request.requestId === "prior"
										? held
										: (() => {
												const r = rowFor(c.placements[0].providerId);
												return r.price + r.extra;
											})(),
								),
							}),
						},
					});
					expect(
						(await broker.resolve({ ...request, requestId: "prior" })).outcome,
					).toBe("resolved");
					const result = await broker.resolve({
						...request,
						requestId: "next",
					});
					const eligible = rows
						.map((r, index) => ({ ...r, index }))
						.filter((r) => r.price + r.extra <= 10 - held)
						.sort((a, b) => a.price - b.price || a.index - b.index);
					if (!eligible.length) expect(result.outcome).toBe("rejected");
					else {
						expect(result.outcome).toBe("resolved");
						expect(result.receipt?.placements[0]?.providerId).toBe(
							`p-${eligible[0].index}`,
						);
						expect(result.receipt?.authorizedUsd).toBe(
							eligible[0].price + eligible[0].extra,
						);
					}
				},
			),
			{ seed: 614521, numRuns: 120 },
		);
	});

	it.each([
		"quote",
		"search attestation",
		"pre-hold attestation",
		"post-hold attestation",
		"gate replacement",
		"gate callback mutation",
		"final callback mutation",
		"billing replacement",
	] as const)("refuses stale or mutated pricing authority during %s", async (stage) => {
		const billing = denyBilling();
		const release = vi.fn();
		let attestations = 0;
		const replacement = {
			quote: () => quote("1"),
			attest: () => ({ liabilityBoundUsd: "1" }),
		};
		const authority = {
			quote: () => {
				if (stage === "quote") deps.pricingAuthority = replacement;
				return quote("1");
			},
			attest: () => {
				attestations++;
				if (stage === "final callback mutation" && attestations === 3)
					authority.attest = () => ({ liabilityBoundUsd: "1" });
				if (
					(stage === "search attestation" && attestations === 1) ||
					(stage === "pre-hold attestation" && attestations === 2) ||
					(stage === "post-hold attestation" && attestations === 3)
				)
					deps.pricingAuthority = replacement;
				return { liabilityBoundUsd: "1" };
			},
		};
		const deps: HoboBrokerDeps = {
			...common,
			pricingAuthority: authority,
			billingPlane: {
				authorize: () => {
					if (stage === "billing replacement")
						deps.pricingAuthority = replacement;
					return billing();
				},
				release,
			},
		};
		if (stage === "gate replacement" || stage === "gate callback mutation") {
			deps.gatePlane = {
				evaluate: async () => {
					if (stage === "gate replacement") deps.pricingAuthority = replacement;
					else authority.attest = () => ({ liabilityBoundUsd: "1" });
					return { effect: "allow", reasons: [], events: [] };
				},
			};
		}
		const result = await createBroker(deps).resolve(request);
		expect(result.outcome).toBe("rejected");
		expect(result.rejection?.reasons[0]?.code).toBe("quote-authority-stale");
		if (
			stage === "post-hold attestation" ||
			stage === "final callback mutation" ||
			stage === "billing replacement"
		) {
			expect(release).toHaveBeenCalledWith(request.requestId, true);
		} else {
			expect(billing).not.toHaveBeenCalled();
		}
	});
});
