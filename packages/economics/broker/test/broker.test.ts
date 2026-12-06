import { definePolicyRule } from "@hobo/contracts";
import { describe, expect, it } from "vitest";
import {
	createBroker,
	foldBrokerDecisions,
	restoreBrokerDecisions,
	snapshotBrokerDecisions,
} from "../src/broker.js";
import { DELIVERY_SUBMITTED_SCHEMA } from "../src/delivery.js";
import { BROKER_EVENTS } from "../src/events.js";
import {
	createGatekeeperGatePlane,
	createReconcilerDeliveryPlane,
	type DeliveryPromotionRequest,
} from "../src/planes.js";
import {
	BrokerParseError,
	effectivePlacementPolicy,
	parseBrokerPolicySet,
} from "../src/policies.js";
import type { BrokerCatalog, BrokerCatalogDefinition } from "../src/types.js";

const def = (
	providerId: string,
	port: string,
	marginalPrice: string,
): BrokerCatalogDefinition => ({
	id: `${providerId}:${port}`,
	providerId,
	port,
	features: ["autoscaling"],
	regions: ["us-east-1", "eu-west-1"],
	cost: { sku: `${providerId}-${port}`, unit: "hour", marginalPrice },
	satisfies: (req) => (req.port === port ? { kind: "full" } : { kind: "none" }),
});

const catalog: BrokerCatalog = {
	catalogHash: "sha256:catalog-abc",
	definitions: () => [
		def("@hobo/cloud-aws", "hobo:http-service", "0.12"),
		def("@hobo/cloud-cloudflare", "hobo:http-service", "0.02"),
	],
};
const basePolicies = {
	schemaVersion: "hobo.broker/v1",
	brokerId: "broker:yard-1",
	placementPolicies: [
		{ id: "pp-bindle", scopeKind: "bindle", objective: "min-cost" },
	],
	billing: {
		quota: "deployments/day",
		quotaUsed: 2,
		quotaLimit: 20,
		budgetUsd: 500,
		spendCapUsd: 100,
	},
	delivery: {
		reconcilerMode: "publisher",
		publisher: {
			target: "argo-cd",
			repository: "https://git.example/hobo-receipts",
		},
		syncMode: "auto",
		prune: true,
	},
};
const req = {
	schemaVersion: "hobo.broker/v1",
	requestId: "req-1",
	scope: { bindleId: "bindle:checkout" },
	requirements: [{ resourceId: "api", port: "hobo:http-service" }],
	spendEstimateUsd: 12,
};
const cfg = {
	trustCallerEstimates: true,
	stationId: "station:test",
	railHash: `sha256:${"a".repeat(64)}`,
	policies: basePolicies,
	catalog,
} as const;

describe("createBroker smoke & decision folding", () => {
	it("places cheapest provider, scales, delivers, folds decisions, and gates policy/residency", async () => {
		const b = createBroker(cfg);
		const ok = await b.resolve(req);
		expect(ok.receipt?.placements[0]?.providerId).toBe(
			"@hobo/cloud-cloudflare",
		);
		expect(
			b.scale({ resourceId: "api", direction: "zero" }).events[0]?.type,
		).toBe(BROKER_EVENTS.ScaleRequested);
		expect(() =>
			b.scale({ resourceId: "api", direction: "zero", replicas: 3 }),
		).toThrow(BrokerParseError);
		const promoReqs: DeliveryPromotionRequest[] = [];
		const pub = createBroker({
			...cfg,
			deliveryPlane: createReconcilerDeliveryPlane({
				requestPromotion: async (r) => {
					promoReqs.push(r);
					return { ok: true, promotionId: "p1", target: "camp:prod" };
				},
			}),
		});
		const pubRes = await pub.resolve(req);
		if (!pubRes.receipt) throw new Error("expected receipt");
		const del = await pub.deliver(pubRes.receipt);
		expect([
			promoReqs.length,
			del.ticket.promotionId,
			del.events[0]?.data.schema,
		]).toEqual([1, "p1", DELIVERY_SUBMITTED_SCHEMA]);

		const rej = await b.resolve({
			...req,
			requestId: "req-2",
			spendEstimateUsd: 9999,
		});
		const rows = foldBrokerDecisions([...ok.events, ...rej.events]);
		expect([
			rows.length,
			restoreBrokerDecisions(snapshotBrokerDecisions(rows)),
		]).toEqual([2, rows]);

		const pol = parseBrokerPolicySet({
			...basePolicies,
			placementPolicies: [
				{
					id: "j",
					scopeKind: "junction",
					objective: "min-cost",
					deniedProviders: ["@hobo/cloud-aws"],
					requireExplicitCamps: true,
				},
			],
		});
		expect(
			effectivePlacementPolicy(pol, {
				bindleId: "bindle:checkout",
				junctionId: "j1",
			})?.requireExplicitCamps,
		).toBe(true);

		const gated = await createBroker({
			...cfg,
			gatePlane: createGatekeeperGatePlane({
				policyPack: {
					id: "p",
					version: "1.0.0",
					rules: [
						definePolicyRule({
							id: "d",
							when: () => true,
							decide: () => ({ effect: "deny", reason: "no" }),
						}),
					],
				},
			}),
		}).resolve(req);
		expect([gated.outcome, gated.rejection?.reasons[0]?.plane]).toEqual([
			"rejected",
			"policy",
		]);
	});
});
