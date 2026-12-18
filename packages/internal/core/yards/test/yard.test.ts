import { camp } from "@hobo/camps";
import { describe, expect, it } from "vitest";
import {
	YARD_BINDING_CONTRACT,
	YardBindingError,
	YardBoundaryError,
	yardToContract,
} from "../src/index.js";
import { yard } from "../src/inventory.js";

describe("yard() — owns provider; zero camps allowed", () => {
	it("declares provider on the yard with zero camps", () => {
		const birchProd = yard("birch-prod", {
			provider: "birch",
			regions: ["eastus2"],
			require: ["private-network", "managed-container-substrate"],
			properties: {
				"birch.subscriptionRef": "subscriptionref://platform-prod",
			},
			camps: [],
		});

		expect(birchProd.providerId).toBe("birch");
		expect(birchProd.camps).toHaveLength(0);
		expect(birchProd.regions).toContain("eastus2");
	});

	it("attaches camps and derives their provider from the yard", () => {
		const prod = camp("prod", {
			envType: "production",
			require: ["managed-container-substrate"],
		});
		const localYard = yard("local", {
			provider: "local",
			camps: [prod],
		});

		expect(localYard.providerId).toBe("local");
		expect(localYard.camps).toHaveLength(1);
		expect(localYard.camps[0]?.derivedProviderId).toBe("local");
		expect(localYard.camps[0]?.id).toBe("local/prod");
	});
	it("places the same provider-neutral Camp in another Yard without changing its declaration", () => {
		const prod = camp("prod", {
			logicalId: "shop/production",
			envType: "production",
			require: ["managed-container-substrate"],
		});
		const original = yard("atlas-prod", { provider: "atlas", camps: [prod] });
		const destination = yard("birch-prod", {
			provider: "birch",
			camps: [prod],
		});
		expect(prod.derivedProviderId).toBeUndefined();
		expect(original.camps[0]).toMatchObject({
			id: "atlas-prod/prod",
			enclosingYardId: "atlas-prod",
			derivedProviderId: "atlas",
		});
		expect(destination.camps[0]).toMatchObject({
			id: "birch-prod/prod",
			enclosingYardId: "birch-prod",
			derivedProviderId: "birch",
		});
		expect(yardToContract(original).camps).toEqual(
			yardToContract(destination).camps,
		);
		const source = original.camps[0];
		if (!source) throw new Error("source Camp missing");
		const moved = yard("birch-moved", { provider: "birch", camps: [source] });
		expect(yardToContract(moved).camps[0]?.logicalId).toBe("shop/production");
		expect(moved.camps[0]).toMatchObject({
			id: "birch-moved/prod",
			logicalId: "shop/production",
			enclosingYardId: "birch-moved",
			derivedProviderId: "birch",
		});
		expect(original.camps[0]).toMatchObject({
			id: "atlas-prod/prod",
			logicalId: "shop/production",
			enclosingYardId: "atlas-prod",
			derivedProviderId: "atlas",
		});
		// SAFETY: this round-trip serializes the validated Camp attached above.
		const restored = JSON.parse(
			JSON.stringify(original.camps[0]),
		) as typeof prod;
		expect(
			yard("ridge-moved", { provider: "ridge", camps: [restored] }).camps[0],
		).toMatchObject({
			id: "ridge-moved/prod",
			logicalId: "shop/production",
			enclosingYardId: "ridge-moved",
			derivedProviderId: "ridge",
		});
	});
	it("retains an explicitly named logical Camp across independently declared placements", () => {
		const prod = camp("prod", {
			logicalId: "checkout/production",
			envType: "production",
		});
		const first = yard("atlas", { provider: "atlas", camps: [prod] });
		const second = yard("birch", { provider: "birch", camps: [prod] });
		expect(first.camps[0]).toMatchObject({
			logicalId: "checkout/production",
			id: "atlas/prod",
			derivedProviderId: "atlas",
		});
		expect(second.camps[0]).toMatchObject({
			logicalId: "checkout/production",
			id: "birch/prod",
			derivedProviderId: "birch",
		});
	});

	it("rejects camps whose derived provider disagrees", () => {
		const atlasCamp = camp("prod", { envType: "production" });
		const attached = Object.assign({}, atlasCamp, {
			derivedProviderId: "atlas",
		});
		expect(() =>
			yard("birch-only", {
				provider: "birch",
				camps: [attached],
			}),
		).toThrow(/disagrees with Yard provider/);
	});

	it("projects yard to its planning contract", () => {
		const y = yard("ridge-edge", {
			provider: { id: "ridge" },
			runtimeId: "ridge-yard-runtime/v1",
			camps: [],
		});
		const contract = yardToContract(y);
		expect(contract.providerId).toBe("ridge");
		expect(contract.runtimeId).toBe("ridge-yard-runtime/v1");
		expect(contract.camps).toEqual([]);
	});

	it("rejects credential-like properties", () => {
		expect(() =>
			yard("bad", {
				provider: "atlas",
				properties: { apiKey: "secret" },
			}),
		).toThrow(/credentials/);
	});

	it("rejects a credential-like key nested two levels deep", () => {
		expect(() =>
			yard("bad", {
				provider: "atlas",
				properties: { database: { connection: { password: "hunter2" } } },
			}),
		).toThrow(/forbidden key: database\.connection\.password/);
	});

	it("keeps __proto__ label keys as data in null-prototype records", () => {
		const y = yard("proto-keys", {
			provider: "atlas",
			properties: { region: "x" },
			labels: JSON.parse('{"__proto__":"label"}'),
		});
		expect(Object.getPrototypeOf(y.properties)).toBeNull();
		expect(Object.entries(y.properties)).toEqual([["region", "x"]]);
		expect(Object.getPrototypeOf(y.labels)).toBeNull();
		expect(Object.entries(y.labels)).toEqual([["__proto__", "label"]]);
	});

	it.each([
		['{"provider":"p","properties":{"__proto__":{"password":"hunter2"}}}'],
		['{"provider":"p","properties":{"limits":{"__proto__":{"cpu":2}}}}'],
		['{"provider":"p","properties":{"constructor":"x"}}'],
		[
			'{"provider":"p","resolverDefaults":{"properties":{"__proto__":{"a":1}}}}',
		],
		[
			'{"provider":"p","bindings":[{"profile":"kv.key-value/v1","productId":"p:kv","properties":{"__proto__":{"a":1}}}]}',
		],
	])("refuses a prototype-bearing property key in %s", (json) => {
		expect(() => yard("y", JSON.parse(json))).toThrow(/prototype-bearing key/);
	});

	it("screens resolver default properties for credentials like Yard properties", () => {
		expect(() =>
			yard("y", {
				provider: "p",
				resolverDefaults: { properties: { password: "hunter2" } },
			}),
		).toThrow("forbidden key: password");
	});
});

describe("yard() — capability binding rows", () => {
	it("defaults to an empty frozen row set", () => {
		const y = yard("atlas-prod", { provider: "atlas" });
		expect(y.bindings).toEqual([]);
		expect(Object.isFrozen(y.bindings)).toBe(true);
	});

	it("canonicalizes authored rows into a sorted set", () => {
		const y = yard("atlas-prod", {
			provider: "atlas",
			bindings: [
				{ profile: "web.static/v1", productId: "atlas:static-website" },
				{ profile: "data.relational/v1", productId: "atlas:managed-postgres" },
			],
		});
		expect(y.bindings.map((b) => b.profile)).toEqual([
			"data.relational/v1",
			"web.static/v1",
		]);
	});

	it("surfaces rows in the planning contract so selection can consume them structurally", () => {
		const y = yard("atlas-prod", {
			provider: "atlas",
			bindings: [
				{
					profile: "data.relational/v1",
					productId: "atlas:managed-postgres",
					require: ["tls"],
				},
			],
		});
		const contract = yardToContract(y);
		expect(contract.bindings).toEqual([
			{
				contract: YARD_BINDING_CONTRACT,
				profile: "data.relational/v1",
				productId: "atlas:managed-postgres",
				require: ["tls"],
				properties: {},
			},
		]);
		expect(Object.isFrozen(contract.bindings)).toBe(true);
	});

	it("refuses a row whose profile is already pinned as a resolver slot", () => {
		let code = "no-error";
		try {
			yard("atlas-prod", {
				provider: "atlas",
				resolverDefaults: {
					pins: [
						{ slot: "data.relational/v1", resolverId: "atlas-rds-resolver/v1" },
					],
				},
				bindings: [
					{
						profile: "data.relational/v1",
						productId: "atlas:managed-postgres",
					},
				],
			});
		} catch (error) {
			code = error instanceof YardBindingError ? error.code : String(error);
		}
		expect(code).toBe("YARD_BINDING_PIN_CONFLICT");
	});

	it("refuses a binding another vendor runs: it needs its own Yard and a junction", () => {
		// Domain and provider boundaries (boundaries.ts): nothing in a Yard is
		// external. A product id names its vendor (`<vendor>.<product>/vN` or
		// `<vendor>:<product>`), so a foreign product is refused at parse time.
		expect(() =>
			yard("atlas-prod", {
				provider: "atlas",
				bindings: [
					{ profile: "kv.key-value/v1", productId: "ridge:memorystore" },
				],
			}),
		).toThrow(YardBoundaryError);
		try {
			yard("atlas-prod", {
				provider: "atlas",
				bindings: [
					{ profile: "kv.key-value/v1", productId: "ridge:memorystore" },
				],
			});
		} catch (error) {
			expect(error).toMatchObject({
				code: "YARD_EXTERNAL_FORBIDDEN",
				violations: [{ productId: "ridge:memorystore", vendor: "ridge" }],
			});
		}
	});

	it("keeps a service the provider runs on our behalf (Marketplace) internal", () => {
		const y = yard("vale-prod", {
			provider: "vale",
			bindings: [
				{
					profile: "kv.redis-compatible/v1",
					productId: "upstash.redis/v1",
					connectivityId: "vale.marketplace/v1",
				},
				{
					profile: "data.postgres/v1",
					productId: "neon.postgres/v1",
					connectivityId: "vale.marketplace/v1",
				},
				{
					profile: "data.postgres/v1",
					productId: "supabase.postgres/v1",
					connectivityId: "vale.marketplace/v1",
				},
				{ profile: "api.http/v1", productId: "vale.function/v1" },
			],
		});
		expect(y.bindings).toHaveLength(4);
		// The same products held directly (not via the provider) are refused.
		expect(() =>
			yard("vale-prod", {
				provider: "vale",
				bindings: [
					{ profile: "data.postgres/v1", productId: "neon.postgres/v1" },
				],
			}),
		).toThrow(/neon\.postgres\/v1 in a Yard whose provider is neon/);
	});

	it("accepts a provider package id as the Yard's provider", () => {
		const y = yard("cf", {
			provider: "@hobo/cloud-coast",
			bindings: [{ profile: "data.sql/v1", productId: "coast.d1/v1" }],
		});
		expect(y.bindings).toHaveLength(1);
	});
});
