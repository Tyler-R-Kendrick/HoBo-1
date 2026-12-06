import { BROKER_CONNECTOR_DEFINITIONS } from "@hobo/cloud-catalog/broker";
import { describe, expect, it } from "vitest";
import { createBroker } from "../src/broker.js";
import {
	createConnectorRegistry,
	foldConnectorRegistry,
	parseConnectorConfig,
} from "../src/connector-registry.js";
import { BROKER_EVENTS } from "../src/events.js";
import { BrokerParseError } from "../src/policies.js";
import type { BrokerCatalog } from "../src/types.js";

describe("connector registry and config", () => {
	it("parses connector kinds, guards origins, folds lifecycle events, and gates broker resolution", async () => {
		const valid = parseConnectorConfig(
			{
				id: "conn-a37",
				kind: "agent37",
				displayName: "Agent37",
				settings: {
					workspaceId: "ws_1",
					apiOrigin: "https://api.agent37.com",
					execOrigin: "https://sandbox.agent37.app",
				},
				credentialRef: "secret-store:ci/KEY",
			},
			BROKER_CONNECTOR_DEFINITIONS,
		);
		expect([valid.kind, valid.enabled]).toEqual(["agent37", true]);
		for (const url of [
			"http://api.agent37.com",
			"https://attacker.example.com",
			"https://api.agent37.com/v1",
		]) {
			expect(() =>
				parseConnectorConfig(
					{
						id: "bad",
						kind: "agent37",
						displayName: "bad",
						settings: { workspaceId: "ws", apiOrigin: url },
					},
					BROKER_CONNECTOR_DEFINITIONS,
				),
			).toThrow(/invalid-connector-origin/);
		}
		expect(() =>
			parseConnectorConfig(
				{ id: "x", kind: "smoke", displayName: "x" },
				BROKER_CONNECTOR_DEFINITIONS,
			),
		).toThrow(BrokerParseError);
		expect(() =>
			parseConnectorConfig(
				{
					id: "gh",
					kind: "github-app",
					displayName: "gh",
					settings: { appId: "1" },
				},
				BROKER_CONNECTOR_DEFINITIONS,
			),
		).toThrow(/connector-settings-missing/);

		const reg = createConnectorRegistry([], BROKER_CONNECTOR_DEFINITIONS);
		const first = reg.register({
			id: "conn-gh",
			kind: "github-app",
			displayName: "GH",
			settings: { appId: "1", installationId: "2" },
		});
		const second = reg.register({
			id: "conn-cf",
			kind: "cloudflare",
			displayName: "CF",
			settings: { accountId: "acct-1" },
		});
		expect([
			first.event.type,
			reg.missingKinds(["github-app", "vercel"]),
		]).toEqual([BROKER_EVENTS.ConnectorRegistered, ["vercel"]]);
		expect(reg.disable("conn-gh").type).toBe(BROKER_EVENTS.ConnectorDisabled);
		expect(reg.byKind("github-app")).toHaveLength(0);
		const byId = new Map(
			foldConnectorRegistry([
				first.event,
				second.event,
				reg.disable("conn-cf"),
			]).map((r) => [r.connectorId, r.enabled]),
		);
		expect([byId.get("conn-gh"), byId.get("conn-cf")]).toEqual([true, false]);

		const catalog: BrokerCatalog = {
			catalogHash: "sha256:cat",
			definitions: () => [
				{
					id: "cf:http",
					providerId: "@hobo/cloud-cloudflare",
					port: "hobo:http-service",
					features: [],
					regions: ["us-east-1"],
					cost: { sku: "cf", unit: "hour", marginalPrice: "0.02" },
					satisfies: () => ({ kind: "full" }),
				},
			],
		};
		const res = await createBroker({
			trustCallerEstimates: true,
			stationId: "station:test",
			railHash: `sha256:${"a".repeat(64)}`,
			policies: {
				schemaVersion: "hobo.broker/v1",
				brokerId: "b1",
				placementPolicies: [
					{ id: "pp", scopeKind: "bindle", objective: "min-cost" },
				],
				billing: {
					quota: "q",
					quotaUsed: 0,
					quotaLimit: 10,
					budgetUsd: 100,
					spendCapUsd: 50,
				},
				delivery: { reconcilerMode: "conductor", syncMode: "manual" },
				requiredConnectorKinds: ["cloudflare"],
			},
			catalog,
			connectors: createConnectorRegistry(
				[
					{
						id: "c1",
						kind: "cloudflare",
						displayName: "CF",
						settings: { accountId: "a" },
					},
				],
				BROKER_CONNECTOR_DEFINITIONS,
			),
		}).resolve({
			schemaVersion: "hobo.broker/v1",
			requestId: "r",
			scope: { bindleId: "b" },
			requirements: [{ resourceId: "api", port: "hobo:http-service" }],
			spendEstimateUsd: 1,
		});
		expect(res.outcome).toBe("resolved");
	});
});
