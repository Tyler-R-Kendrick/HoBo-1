import { create } from "@bufbuild/protobuf";
import {
	QuoteVectorSchema,
	quoteHashOf,
	RATING_ALGORITHM_VERSION,
} from "@hobo/economics-pricing";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { createBroker, type HoboBrokerDeps } from "../src/broker.js";
import { createBrokerHttpHandler } from "../src/http.js";
import { createReconcilerDeliveryPlane } from "../src/planes.js";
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

const okDoc = () => ({
	reconcilerMode: "conductor" as const,
	target: "local",
	document: {},
});

const defaultAttest = () => ({ liabilityBoundUsd: "5" });

describe("broker delivery authorization", () => {
	it("refuses callback mutation, provider swap, forged/foreign/expired/stale receipts without releasing holds", async () => {
		for (const mode of ["callback", "swap"] as const) {
			let dispatching = false;
			const submit = vi.fn(async () => okDoc());
			const authority = {
				quote: () => quote("1"),
				attest: () => {
					if (dispatching) {
						if (mode === "callback") authority.attest = defaultAttest;
						else
							deps.pricingAuthority = {
								quote: () => quote("1"),
								attest: defaultAttest,
							};
					}
					return defaultAttest();
				},
			};
			const deps: HoboBrokerDeps = {
				...common,
				pricingAuthority: authority,
				deliveryPlane: { submit },
			};
			const broker = createBroker(deps);
			const receipt = (await broker.resolve(request)).receipt;
			if (!receipt) throw new Error("expected a receipt");
			dispatching = true;
			await expect(broker.deliver(receipt)).rejects.toThrow(
				/delivery-quote-stale/u,
			);
			expect(submit).not.toHaveBeenCalled();
		}

		const submit = vi.fn(async () => okDoc());
		const release = vi.fn();
		let fresh = true;
		const environment = {
			environmentId: "env",
			approved: true,
			approvedProviders: ["provider"],
		};
		const makeBr = () =>
			createBroker({
				...common,
				environment,
				pricingAuthority: {
					quote: () => quote("1"),
					attest: () => (fresh ? defaultAttest() : undefined),
				},
				billingPlane: {
					authorize: () => ({
						ok: true,
						reasons: [],
						reservationCreated: true,
					}),
					release,
				},
				deliveryPlane: { submit },
			});
		const b1 = makeBr();
		const receipt = (await b1.resolve(request)).receipt;
		if (!receipt) throw new Error("expected a receipt");
		await expect(
			b1.deliver({
				...receipt,
				placements: receipt.placements.map((p) => ({
					...p,
					providerId: "attacker",
				})),
			}),
		).rejects.toThrow(/delivery-receipt-untrusted/u);
		await expect(makeBr().deliver(receipt)).rejects.toThrow(
			/delivery-receipt-untrusted/u,
		);
		expect(
			(
				await createBrokerHttpHandler(b1)({
					method: "POST",
					path: "/broker/deliver",
					body: { ...receipt, authorizedUsd: 0 },
				})
			).status,
		).toBe(400);

		fresh = false;
		await expect(b1.deliver(receipt)).rejects.toThrow(/delivery-quote-stale/u);
		fresh = true;
		environment.approved = false;
		await expect(b1.deliver(receipt)).rejects.toThrow(
			/delivery-context-stale/u,
		);
		expect(submit).not.toHaveBeenCalled();
		expect(release).not.toHaveBeenCalled();
	});

	it("dispatches at most once across concurrency, retries, reentrancy, snapshot mutation, and ambiguous transport failures", async () => {
		let finish: (() => void) | undefined;
		const wait = new Promise<void>((r) => {
			finish = r;
		});
		let seen = "";
		const submit = vi.fn(
			async (
				r: NonNullable<
					Awaited<
						ReturnType<ReturnType<typeof createBroker>["resolve"]>
					>["receipt"]
				>,
			) => {
				await wait;
				seen = r.placements[0]?.providerId ?? "";
				return okDoc();
			},
		);
		const b = createBroker({
			...common,
			pricingAuthority: { quote: () => quote("1"), attest: defaultAttest },
			deliveryPlane: { submit },
		});
		const receipt = (await b.resolve(request)).receipt;
		if (!receipt?.placements[0]) throw new Error("expected a receipt");
		const first = b.deliver(receipt);
		const second = b.deliver(receipt).then(
			() => undefined,
			(e) => e,
		);
		receipt.placements[0].providerId = "changed";
		await Promise.resolve();
		finish?.();
		await first;
		expect(await second).toMatchObject({ code: "delivery-already-claimed" });
		receipt.placements[0].providerId = "provider";
		await expect(b.deliver(receipt)).rejects.toThrow(
			/delivery-already-claimed/u,
		);
		expect(seen).toBe("provider");
		expect(submit).toHaveBeenCalledTimes(1);

		const failingSubmit = vi.fn(async () => {
			throw new Error("connection closed after submission");
		});
		const failBr = createBroker({
			...common,
			pricingAuthority: { quote: () => quote("1"), attest: defaultAttest },
			deliveryPlane: { submit: failingSubmit },
		});
		const r2 = (await failBr.resolve(request)).receipt;
		if (!r2) throw new Error("expected a receipt");
		await expect(failBr.deliver(r2)).rejects.toThrow(/connection closed/u);
		await expect(failBr.deliver(r2)).rejects.toThrow(
			/delivery-already-claimed/u,
		);
		expect(failingSubmit).toHaveBeenCalledTimes(1);

		let reenter = false;
		let retried: Promise<unknown> | undefined;
		let r3: typeof r2 | undefined;
		const reSubmit = vi.fn(async () => okDoc());
		const reBr = createBroker({
			...common,
			pricingAuthority: {
				quote: () => quote("1"),
				attest: () => {
					if (reenter && r3) retried = reBr.deliver(r3).catch((e) => e);
					return defaultAttest();
				},
			},
			deliveryPlane: { submit: reSubmit },
		});
		r3 = (await reBr.resolve(request)).receipt;
		if (!r3) throw new Error("expected a receipt");
		reenter = true;
		await reBr.deliver(r3);
		expect(await retried).toMatchObject({ code: "delivery-already-claimed" });
		expect(reSubmit).toHaveBeenCalledTimes(1);

		const reconcilerBr = createBroker({
			...common,
			pricingAuthority: { quote: () => quote("1"), attest: defaultAttest },
			deliveryPlane: createReconcilerDeliveryPlane({
				requestPromotion: async () => {
					throw new Error("lost reply");
				},
			}),
		});
		const r4 = (await reconcilerBr.resolve(request)).receipt;
		if (!r4) throw new Error("expected a receipt");
		await expect(reconcilerBr.deliver(r4)).rejects.toMatchObject({
			code: "delivery-transport-failed",
			remediation: expect.stringMatching(/reconcil/iu),
		});
	});

	it("serializes concurrent resolution, rechecks context post-attestation, and blocks second receipt replay", async () => {
		let finish: (() => void) | undefined;
		const waiting = new Promise<void>((r) => {
			finish = r;
		});
		const concBr = createBroker({
			...common,
			pricingAuthority: {
				quote: async () => {
					await waiting;
					return quote("1");
				},
				attest: defaultAttest,
			},
			billingPlane: {
				authorize: () => ({ ok: true, reasons: [], reservationCreated: true }),
			},
		});
		const p1 = concBr.resolve(request);
		const p2 = concBr.resolve(request);
		finish?.();
		expect((await Promise.all([p1, p2])).map((x) => x.outcome).sort()).toEqual([
			"rejected",
			"resolved",
		]);
		expect((await concBr.resolve(request)).rejection?.reasons[0]?.code).toBe(
			"reservation-replay-requires-reconciliation",
		);

		const environment = {
			environmentId: "env",
			approved: true,
			approvedProviders: ["provider"],
		};
		let revoke = false;
		const submit = vi.fn(async () => okDoc());
		const envBr = createBroker({
			...common,
			environment,
			pricingAuthority: {
				quote: () => quote("1"),
				attest: () => {
					if (revoke) environment.approved = false;
					return defaultAttest();
				},
			},
			deliveryPlane: { submit },
		});
		const receipt = (await envBr.resolve(request)).receipt;
		if (!receipt) throw new Error("expected a receipt");
		revoke = true;
		await expect(envBr.deliver(receipt)).rejects.toThrow(
			/delivery-context-stale/u,
		);
		expect(submit).not.toHaveBeenCalled();
	});

	it("submits at most once across generated stale, forged and retry histories", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.array(
					fc.constantFrom(
						"expire",
						"refresh",
						"fail",
						"recover",
						"forged",
						"deliver",
					),
					{ minLength: 1, maxLength: 14 },
				),
				async (steps) => {
					let fresh = true;
					let fails = false;
					let calls = 0;
					const release = vi.fn();
					const broker = createBroker({
						...common,
						pricingAuthority: {
							quote: () => quote("1"),
							attest: () => (fresh ? defaultAttest() : undefined),
						},
						billingPlane: {
							authorize: () => ({
								ok: true,
								reasons: [],
								reservationCreated: true,
							}),
							release,
						},
						deliveryPlane: {
							submit: async () => {
								calls++;
								if (fails) throw new Error("uncertain");
								return okDoc();
							},
						},
					});
					const receipt = (await broker.resolve(request)).receipt;
					if (!receipt) throw new Error("expected a receipt");
					let claimed = false;
					for (const step of steps) {
						if (step === "expire") fresh = false;
						else if (step === "refresh") fresh = true;
						else if (step === "fail") fails = true;
						else if (step === "recover") fails = false;
						else {
							const input =
								step === "forged" ? { ...receipt, authorizedUsd: 0 } : receipt;
							const before = calls;
							try {
								await broker.deliver(input);
							} catch {}
							const shouldDispatch = step === "deliver" && fresh && !claimed;
							expect(calls - before).toBe(shouldDispatch ? 1 : 0);
							if (shouldDispatch) claimed = true;
						}
						expect(calls).toBeLessThanOrEqual(1);
					}
					expect(release).not.toHaveBeenCalled();
				},
			),
			{ seed: 614517, numRuns: 250 },
		);
	});
});
