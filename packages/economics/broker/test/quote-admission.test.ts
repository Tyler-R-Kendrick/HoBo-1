import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import {
	QuoteVectorSchema,
	quoteHashOf,
	RATING_ALGORITHM_VERSION,
} from "@hobo/economics-pricing";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { ResolutionReceiptSchema } from "../src/_generated/broker_pb.js";
import { createBroker } from "../src/broker.js";
import { createBrokerHttpHandler } from "../src/http.js";
import {
	generateResolutionSigningKey,
	verifyResolution,
} from "../src/signing.js";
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

describe("broker quote-backed admission", () => {
	it("enforces pricing authority requirement, attestation binding, receipt signing, and pre-hold failure guards", async () => {
		const allowGate = () => ({
			effect: "allow" as const,
			reasons: [],
			events: [],
		});
		const allowBill = () => ({
			ok: true,
			reasons: [],
			reservationCreated: true,
		});
		const g0 = vi.fn(allowGate);
		const b0 = vi.fn(allowBill);
		const missingAuth = await createBroker({
			...common,
			gatePlane: { evaluate: g0 },
			billingPlane: { authorize: b0 },
		}).resolve(request);
		expect(missingAuth.outcome).toBe("rejected");
		expect(missingAuth.rejection?.reasons.map((r) => r.code)).toContain(
			"quote-authority-required",
		);
		expect(g0).not.toHaveBeenCalled();
		expect(b0).not.toHaveBeenCalled();

		const g1 = vi.fn(allowGate);
		const b1 = vi.fn(allowBill);
		const p1 = {
			quote: vi.fn(
				async (
					context: Parameters<
						NonNullable<
							Parameters<typeof createBroker>[0]["pricingAuthority"]
						>["quote"]
					>[0],
				) => {
					expect(context.placements[0].definitionId).toBe(definition.id);
					expect(context.request.requestId).toBe(request.requestId);
					expect(context.bindingDigest).toMatch(/^sha256:/u);
					return quote("1");
				},
			),
			attest: vi.fn(
				(
					context: Parameters<
						NonNullable<
							Parameters<typeof createBroker>[0]["pricingAuthority"]
						>["attest"]
					>[0],
					candidate: ReturnType<typeof quote>,
				) =>
					candidate.quoteHash === quoteHashOf(candidate) &&
					context.placements[0].definitionId === definition.id
						? { liabilityBoundUsd: "5" }
						: undefined,
			),
		};
		expect(
			(
				await createBroker({
					...common,
					pricingAuthority: p1,
					gatePlane: { evaluate: g1 },
					billingPlane: { authorize: b1 },
				}).resolve(request)
			).outcome,
		).toBe("resolved");
		expect(g1.mock.calls[0]?.[0].request.context.costEstimateUsd).toBe(5);
		expect(b1.mock.calls[0]?.[0].spendEstimateUsd).toBe(5);
		expect(b1.mock.calls[0]?.[0].requestDigest).toContain(
			p1.quote.mock.calls[0]?.[0].bindingDigest,
		);

		const key = generateResolutionSigningKey();
		const offered = quote("1");
		const signed = await createBroker({
			...common,
			signingKey: key,
			pricingAuthority: {
				quote: () => offered,
				attest: () => ({ liabilityBoundUsd: "5" }),
			},
		}).resolve(request);
		if (!signed.receipt || !signed.signature)
			throw new Error("expected a signed receipt");
		expect([
			signed.receipt.quoteHash,
			signed.receipt.authorizedUsd,
			verifyResolution(signed.receipt, signed.signature, key.publicKeyPem),
			verifyResolution(
				{ ...signed.receipt, authorizedUsd: 0 },
				signed.signature,
				key.publicKeyPem,
			),
			verifyResolution(
				{ ...signed.receipt, quoteHash: "sha256:forged" },
				signed.signature,
				key.publicKeyPem,
			),
		]).toEqual([offered.quoteHash, 5, true, false, false]);
		expect(signed.receipt.pricingBindingDigest).toMatch(/^sha256:/u);

		for (const attestation of [undefined, { liabilityBoundUsd: "11" }]) {
			const b = vi.fn(allowBill);
			expect(
				(
					await createBroker({
						...common,
						pricingAuthority: {
							quote: () => quote("1"),
							attest: () => attestation,
						},
						billingPlane: { authorize: b },
					}).resolve(request)
				).outcome,
			).toBe("rejected");
			expect(b).not.toHaveBeenCalled();
		}

		let checks = 0;
		const bRecheck = vi.fn(allowBill);
		const rechecked = await createBroker({
			...common,
			pricingAuthority: {
				quote: () => quote("1"),
				attest: () => (++checks === 1 ? { liabilityBoundUsd: "5" } : undefined),
			},
			gatePlane: { evaluate: async () => allowGate() },
			billingPlane: { authorize: bRecheck },
		}).resolve(request);
		expect(rechecked.rejection?.reasons.map((e) => e.code)).toContain(
			"quote-provenance-invalid",
		);
		expect(checks).toBe(2);
		expect(bRecheck).not.toHaveBeenCalled();

		const changedCat = { ...catalog };
		const bCat = vi.fn(allowBill);
		const catRes = await createBroker({
			...common,
			catalog: changedCat,
			pricingAuthority: {
				quote: () => quote("1"),
				attest: () => ({ liabilityBoundUsd: "5" }),
			},
			gatePlane: {
				evaluate: async () => {
					changedCat.catalogHash = "sha256:changed";
					return allowGate();
				},
			},
			billingPlane: { authorize: bCat },
		}).resolve(request);
		expect(catRes.rejection?.reasons.map((e) => e.code)).toContain(
			"catalog-snapshot-stale",
		);
		expect(bCat).not.toHaveBeenCalled();

		const mutOffered = quote("1");
		const origHash = mutOffered.quoteHash;
		const pinned = await createBroker({
			...common,
			pricingAuthority: {
				quote: () => mutOffered,
				attest: () => {
					if (!mutOffered.incremental?.billed) throw new Error("fixture");
					mutOffered.incremental.billed.decimal = "0";
					mutOffered.quoteHash = quoteHashOf(mutOffered);
					return { liabilityBoundUsd: "5" };
				},
			},
		}).resolve(request);
		expect(pinned.outcome).toBe("resolved");
		expect(
			pinned.events.find((e) => e.type === "broker.Resolved")?.data.quoteHash,
		).toBe(origHash);

		const bWork = vi.fn(allowBill);
		expect(
			(
				await createBroker({
					...common,
					pricingAuthority: {
						quote: (ctx) => {
							ctx.placements[0].providerId = "other";
							return quote("0");
						},
						attest: () => ({ liabilityBoundUsd: "0" }),
					},
					billingPlane: { authorize: bWork },
				}).resolve(request)
			).outcome,
		).toBe("rejected");
		expect(bWork).not.toHaveBeenCalled();
	});

	it("refuses missing holds, mid-gate environment/catalog changes, guest requests, and preserves receipt wire fields", async () => {
		const missingHold = await createBroker({
			...common,
			pricingAuthority: {
				quote: () => quote("1"),
				attest: () => ({ liabilityBoundUsd: "5" }),
			},
			billingPlane: { authorize: () => ({ ok: true, reasons: [] }) },
		}).resolve(request);
		expect(missingHold.outcome).toBe("rejected");
		expect(missingHold.rejection?.reasons.map((e) => e.code)).toContain(
			"reservation-evidence-required",
		);

		const env1 = {
			environmentId: "env",
			approved: true,
			approvedProviders: ["provider"],
		};
		const bEnv = vi.fn(() => ({
			ok: true,
			reasons: [],
			reservationCreated: true,
		}));
		const revEnv = await createBroker({
			...common,
			environment: env1,
			pricingAuthority: {
				quote: () => quote("1"),
				attest: () => ({ liabilityBoundUsd: "5" }),
			},
			gatePlane: {
				evaluate: async () => {
					env1.approved = false;
					return { effect: "allow", reasons: [], events: [] };
				},
			},
			billingPlane: { authorize: bEnv },
		}).resolve(request);
		expect(revEnv.rejection?.reasons.map((e) => e.code)).toContain(
			"environment-stale",
		);
		expect(bEnv).not.toHaveBeenCalled();

		const chCat = { ...catalog };
		const release = vi.fn();
		expect(
			(
				await createBroker({
					...common,
					catalog: chCat,
					pricingAuthority: {
						quote: () => quote("1"),
						attest: () => ({ liabilityBoundUsd: "5" }),
					},
					billingPlane: {
						authorize: () => {
							chCat.catalogHash = "sha256:changed";
							return { ok: true, reasons: [], reservationCreated: true };
						},
						release,
					},
				}).resolve(request)
			).outcome,
		).toBe("rejected");
		expect(release).toHaveBeenCalledWith(request.requestId, true);

		const bGuest = vi.fn(() => ({
			ok: true,
			reasons: [],
			reservationCreated: true,
		}));
		await expect(
			createBroker({
				...common,
				billingPlane: { authorize: bGuest },
			}).resolve({ ...request, guest: { recipeId: "recipe" } }),
		).rejects.toThrow(/guest-resolution-unavailable/u);
		expect(bGuest).not.toHaveBeenCalled();

		for (const field of ["catalog", "environment"] as const) {
			const c2 = { ...catalog };
			const env2 = {
				environmentId: "env",
				approved: true,
				approvedProviders: ["provider"],
			};
			const b2 = vi.fn(() => ({
				ok: true,
				reasons: [],
				reservationCreated: true,
			}));
			let checks = 0;
			expect(
				(
					await createBroker({
						...common,
						catalog: c2,
						environment: env2,
						pricingAuthority: {
							quote: () => quote("1"),
							attest: () => {
								if (++checks === 2) {
									if (field === "catalog") c2.catalogHash = "sha256:changed";
									else env2.approved = false;
								}
								return { liabilityBoundUsd: "5" };
							},
						},
						billingPlane: { authorize: b2 },
					}).resolve(request)
				).outcome,
			).toBe("rejected");
			expect(b2).not.toHaveBeenCalled();
		}

		const wire = create(ResolutionReceiptSchema, {
			quoteHash: "sha256:quote",
			pricingBindingDigest: "sha256:binding",
			authorizedUsd: 0,
		});
		const decoded = fromBinary(
			ResolutionReceiptSchema,
			toBinary(ResolutionReceiptSchema, wire),
		);
		expect([
			decoded.authorizedUsd,
			decoded.quoteHash,
			decoded.pricingBindingDigest,
		]).toEqual([0, "sha256:quote", "sha256:binding"]);

		const delivered = vi.fn((receipt) => ({
			reconcilerMode: "conductor" as const,
			target: "local",
			document: {},
			receipt,
		}));
		const br = createBroker({
			...common,
			pricingAuthority: {
				quote: () => quote("0"),
				attest: () => ({ liabilityBoundUsd: "0" }),
			},
			deliveryPlane: { submit: delivered },
		});
		const res = await br.resolve(request);
		if (!res.receipt) throw new Error("expected a receipt");
		const handler = createBrokerHttpHandler(br);
		expect(
			(
				await handler({
					method: "POST",
					path: "/broker/deliver",
					body: res.receipt,
				})
			).status,
		).toBe(200);
		expect(delivered.mock.calls[0]?.[0]).toEqual(res.receipt);
		const partial = { ...res.receipt };
		delete partial.authorizedUsd;
		expect(
			(
				await handler({
					method: "POST",
					path: "/broker/deliver",
					body: partial,
				})
			).status,
		).toBe(400);
	});

	it("enforces quote, environment and hold guards across generated admissions", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.integer({ min: 0, max: 12 }),
				fc.integer({ min: 0, max: 12 }),
				fc.boolean(),
				fc.boolean(),
				fc.boolean(),
				async (quoted, bound, attested, revoked, holdConfirmed) => {
					const environment = {
						environmentId: "env",
						approved: true,
						approvedProviders: ["provider"],
					};
					const billed: number[] = [];
					const broker = createBroker({
						...common,
						environment,
						pricingAuthority: {
							quote: () => quote(String(quoted)),
							attest: () =>
								attested ? { liabilityBoundUsd: String(bound) } : undefined,
						},
						gatePlane: {
							evaluate: async () => {
								if (revoked) environment.approved = false;
								return { effect: "allow", reasons: [], events: [] };
							},
						},
						billingPlane: {
							authorize: (input) => {
								billed.push(input.spendEstimateUsd);
								return holdConfirmed
									? { ok: true, reasons: [], reservationCreated: true }
									: { ok: true, reasons: [] };
							},
						},
					});
					const result = await broker.resolve(request);
					const expected =
						attested &&
						bound >= quoted &&
						bound <= 10 &&
						!revoked &&
						holdConfirmed;
					expect(result.outcome === "resolved").toBe(expected);
					if (billed.length) expect(billed).toEqual([bound]);
					if (expected) expect(result.receipt?.authorizedUsd).toBe(bound);
				},
			),
			{ seed: 614516, numRuns: 350 },
		);
	});

	it("retains no new hold when a quote expires while billing creates it", async () => {
		let fresh = true;
		const release = vi.fn();
		const broker = createBroker({
			...common,
			pricingAuthority: {
				quote: () => quote("1"),
				attest: () => (fresh ? { liabilityBoundUsd: "5" } : undefined),
			},
			billingPlane: {
				authorize: () => {
					fresh = false;
					return { ok: true, reasons: [], reservationCreated: true };
				},
				release,
			},
		});
		const result = await broker.resolve(request);
		expect(result.outcome).toBe("rejected");
		expect(release).toHaveBeenCalledWith(request.requestId, true);
	});
});
