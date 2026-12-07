import { describe, expect, it } from "vitest";
import {
	BrokerParseError,
	effectivePlacementPolicy,
	parseBillingPolicy,
	parseBrokerPolicySet,
	parseBrokerRequest,
	parseDeliveryPolicy,
	parsePlacementPolicy,
	parseResourceRequirement,
	parseTopologyScope,
} from "../src/policies.js";
import { BROKER_SCHEMA_VERSION, type TopologyScope } from "../src/types.js";

const pBase = { id: "p1", scopeKind: "bindle", objective: "min-cost" };
const setBase = {
	schemaVersion: BROKER_SCHEMA_VERSION,
	brokerId: "b1",
	billing: { quota: "standard" },
};

describe("broker policy and request boundaries", () => {
	it("rejects malformed policy/request inputs and preserves codes", () => {
		const cases: ReadonlyArray<readonly [() => void, string]> = [
			[() => parsePlacementPolicy([]), "invalid-placement-policy"],
			[
				() => parsePlacementPolicy({ ...pBase, scopeKind: "tenant" }),
				"invalid-scope-kind",
			],
			[
				() => parsePlacementPolicy({ ...pBase, objective: "fastest" }),
				"invalid-objective",
			],
			[
				() => parsePlacementPolicy({ ...pBase, objective: "pinned" }),
				"pinned-provider-required",
			],
			[() => parseBillingPolicy({}), "invalid-billing-policy"],
			[
				() =>
					parseBillingPolicy({ quota: "s", quota_used: 10, quota_limit: 5 }),
				"quota-overflow",
			],
			[
				() => parseDeliveryPolicy({ reconcilerMode: "push" }),
				"invalid-reconciler-mode",
			],
			[
				() =>
					parseDeliveryPolicy({
						reconcilerMode: "conductor",
						sync_mode: "hourly",
					}),
				"invalid-sync-mode",
			],
			[
				() => parseDeliveryPolicy({ reconcilerMode: "publisher" }),
				"publisher-required",
			],
			[
				() =>
					parseDeliveryPolicy({
						reconcilerMode: "agent",
						publisher: { target: "flux" },
					}),
				"publisher-mode-mismatch",
			],
			[
				() => parseDeliveryPolicy({ engine: "argo" }),
				"invalid-delivery-policy",
			],
			[
				() => parseBrokerPolicySet({ ...setBase, schemaVersion: "v0" }),
				"unsupported-schema",
			],
			[
				() =>
					parseBrokerPolicySet({
						...setBase,
						required_connector_kinds: ["bad kind"],
					}),
				"invalid-connector-kind",
			],
			[
				() =>
					parseBrokerRequest({
						schemaVersion: BROKER_SCHEMA_VERSION,
						requestId: "r1",
						scope: { bindleId: "a" },
						requirements: [],
					}),
				"empty-requirements",
			],
			[
				() => parseResourceRequirement({ resourceId: "db" }),
				"invalid-requirement",
			],
		];
		for (const [fn, code] of cases) {
			let actual = "none";
			try {
				fn();
			} catch (e) {
				if (e instanceof BrokerParseError) actual = e.code;
			}
			expect(actual).toBe(code);
		}
	});

	it("parses snake_case fields, defaults, scopes, and merges layered policies", () => {
		const pp = parsePlacementPolicy({
			id: "p1",
			scope_kind: "camp",
			objective: "pinned",
			pinned_provider_id: "aws",
			require_explicit_camps: true,
		});
		expect([
			pp.scopeKind,
			pp.pinnedProviderId,
			pp.requireExplicitCamps,
		]).toEqual(["camp", "aws", true]);
		expect(parseBillingPolicy({ quota: "standard" })).toMatchObject({
			quotaUsed: 0,
			quotaLimit: 0,
			budgetUsd: 0,
			spendCapUsd: 0,
		});
		expect(
			parseDeliveryPolicy({
				reconciler_mode: "publisher",
				publisher: { target: "flux", repository: "https://git.example/r" },
				sync_mode: "auto",
				prune: true,
			}),
		).toMatchObject({
			reconcilerMode: "publisher",
			syncMode: "auto",
			prune: true,
		});
		const defaults = parseBrokerPolicySet({
			...setBase,
			placement_policies: "all",
		});
		expect([
			defaults.placementPolicies,
			defaults.delivery.reconcilerMode,
		]).toEqual([[], "conductor"]);
		const reqParsed = parseBrokerRequest({
			schema_version: BROKER_SCHEMA_VERSION,
			request_id: "r2",
			scope: { bindle_id: "app" },
			requirements: [{ resource_id: "db", port: "hobo:sql" }],
			spend_estimate_usd: 12.5,
		});
		expect([reqParsed.requestId, reqParsed.spendEstimateUsd]).toEqual([
			"r2",
			12.5,
		]);
		expect(
			parseTopologyScope({
				bindleId: "app",
				camp_id: "c",
				yard_id: "y",
				junction_id: "j",
			}),
		).toEqual({ bindleId: "app", campId: "c", yardId: "y", junctionId: "j" });
		expect(
			parseResourceRequirement({
				resourceId: "db",
				port: "hobo:sql",
				features: ["ha", 7, "", null, "backup"],
			}).features,
		).toEqual(["ha", "backup"]);

		const scope: TopologyScope = {
			bindleId: "app",
			campId: "c",
			yardId: "y",
			junctionId: "j",
		};
		const set = parseBrokerPolicySet({
			...setBase,
			placementPolicies: [
				{
					id: "b1",
					scopeKind: "bindle",
					objective: "pinned",
					pinnedProviderId: "aws",
					deniedProviders: ["gcp"],
					requireExplicitCamps: false,
				},
				{
					id: "j1",
					scopeKind: "junction",
					objective: "min-cost",
					deniedProviders: ["aws"],
					requireExplicitCamps: true,
					allowedProviders: ["aws"],
				},
			],
		});
		const merged = effectivePlacementPolicy(set, scope);
		expect([
			merged?.id,
			merged?.objective,
			merged?.requireExplicitCamps,
			merged?.contributingPolicyIds,
		]).toEqual(["b1", "pinned", true, ["j1", "b1"]]);
	});
});
