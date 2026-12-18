import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { JsonObject } from "@hobo/core/json";
import { describe, expect, it } from "vitest";
import { createBroker } from "../../src/broker.js";
import { createBrokerHttpHandler } from "../../src/http.js";
import type {
	BrokerCatalog,
	BrokerCatalogDefinition,
} from "../../src/types.js";

const packageRoot = dirname(fileURLToPath(import.meta.url));
const pact = JSON.parse(
	readFileSync(
		join(packageRoot, "../pacts/broker_resolution.pact.json"),
		"utf8",
	),
);

function definition(
	providerId: string,
	marginalPrice: string,
): BrokerCatalogDefinition {
	return {
		id: `${providerId}:hobo:http-service`,
		providerId,
		port: "hobo:http-service",
		features: [],
		regions: ["us-east-1"],
		cost: { sku: `${providerId}-svc`, unit: "hour", marginalPrice },
		satisfies: (req) =>
			req.port === "hobo:http-service" ? { kind: "full" } : { kind: "none" },
	};
}

const catalog: BrokerCatalog = {
	catalogHash: "sha256:test-catalog",
	definitions: () => [
		definition("@hobo/provider-pricey", "0.25"),
		definition("@hobo/provider-cheap", "0.01"),
	],
};

const broker = createBroker({
	trustCallerEstimates: true,
	stationId: "station:test",
	railHash:
		"sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
	policies: {
		schemaVersion: "hobo.broker/v1",
		brokerId: "broker:test-yard",
		placementPolicies: [
			{ id: "pp-default", scopeKind: "bindle", objective: "min-cost" },
			{
				id: "pp-junction-lockdown",
				scopeKind: "junction",
				objective: "min-cost",
				requireExplicitCamps: true,
			},
		],
		billing: {
			quota: "deployments/day",
			quotaUsed: 0,
			quotaLimit: 10,
			budgetUsd: 1000,
			spendCapUsd: 50,
		},
		delivery: { reconcilerMode: "conductor", syncMode: "manual" },
	},
	catalog,
});

const handle = createBrokerHttpHandler(broker);

describe("HoBo Broker resolve surface — provider verification of the pact", () => {
	for (const interaction of pact.interactions) {
		it(interaction.description, async () => {
			const response = await handle({
				method: interaction.request.method,
				path: interaction.request.path,
				body: interaction.request.body,
			});
			expect(response.status).toBe(interaction.response.status);
			expect(response.body.outcome).toBe(interaction.response.body.outcome);

			const expectedReceipt = interaction.response.body.receipt;
			if (expectedReceipt !== undefined) {
				const receipt = response.body.receipt as JsonObject;
				expect(receipt.requestId).toBe(expectedReceipt.requestId);
				const placements = receipt.placements as Array<JsonObject>;
				expect(placements[0]?.providerId).toBe(
					expectedReceipt.placements[0].providerId,
				);
			}
			const expectedRejection = interaction.response.body.rejection;
			if (expectedRejection !== undefined) {
				const rejection = response.body.rejection as {
					reasons: Array<JsonObject>;
				};
				expect(rejection.reasons[0]?.plane).toBe(
					expectedRejection.reasons[0].plane,
				);
				expect(rejection.reasons[0]?.code).toBe(
					expectedRejection.reasons[0].code,
				);
			}
			const expectedTypes = (
				interaction.response.body.events as Array<{ type: string }>
			).map((event) => event.type);
			const actualTypes = (response.body.events as Array<{ type: string }>).map(
				(event) => event.type,
			);
			for (const type of expectedTypes) {
				expect(actualTypes).toContain(type);
			}
		});
	}
});
