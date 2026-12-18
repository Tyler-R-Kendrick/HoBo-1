/**
 * Camp authoring: canonicalization, the provider-neutrality guards, and Yard
 * attachment.
 *
 * A Camp exists to be placeable on any provider. Every guard here stops the
 * same class of failure: a Camp that names a provider, an account, or a region
 * still builds and still deploys — on exactly one provider — and nobody finds
 * out until a migration. The canonicalization assertions guard the other
 * silent failure: two authors writing the same Camp producing two different
 * identities, and therefore two different placement receipts.
 */

import { CAMP_TIERS } from "@hobo/core";
/* oxlint-disable anti-slop/no-shape-in-symbol-names, anti-slop/no-unknown-parameters, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type -- SAFETY: test helpers intentionally inspect controlled canonicalization fixtures. */
import { describe, expect, it } from "vitest";

import {
	attachCampToYard,
	CAMP_PROVIDER_SELECTION_FORBIDDEN,
	camp,
	campToContract,
	withResolvers,
} from "../src/camp.js";
import { TOPOLOGY_CONTRACT_VERSION } from "../src/types.js";

function codeOf(error: unknown): string | undefined {
	return (error as { code?: string }).code;
}

function expectMigrationRefusal(run: () => unknown, match: RegExp): void {
	try {
		run();
	} catch (error) {
		expect((error as Error).message).toMatch(match);

		expect(codeOf(error)).toBe(CAMP_PROVIDER_SELECTION_FORBIDDEN);
		return;
	}
	expect.unreachable(`expected a refusal matching ${match}`);
}

describe("camp() — identity and naming", () => {
	it("builds a frozen Camp stamped with the topology contract version", () => {
		const result = camp("prod", { envType: "production" });
		expect(result.kind).toBe("camp");
		expect(result.contract).toBe(TOPOLOGY_CONTRACT_VERSION);
		expect(Object.isFrozen(result)).toBe(true);
		expect(Object.isFrozen(result.require)).toBe(true);
		expect(Object.isFrozen(result.labels)).toBe(true);
	});

	it("takes the last path segment of a slashed name as the env", () => {
		const result = camp("acme/prod", { envType: "production" });
		expect(result.env).toBe("prod");
		expect(result.id).toBe("prod");
		expect(result.name).toBe("prod");
	});

	it("keeps id and name identical", () => {
		const result = camp("staging", { envType: "staging" });
		expect(result.id).toBe(result.name);
	});

	it("rejects an empty name", () => {
		expect(() => camp("", { envType: "development" })).toThrowError(TypeError);
	});

	it("preserves an unplaced Camp name regardless of suffix", () => {
		for (const provider of [
			"local",
			"aws",
			"azure",
			"gcp",
			"cloudflare",
			"oci",
			"wasm-sandbox",
		]) {
			expect(camp(`prod-${provider}`).id, provider).toBe(`prod-${provider}`);
		}
		expect(camp("prod-AWS").id).toBe("prod-AWS");
	});

	it("keeps a name that is only a provider word", () => {
		expect(camp("local", { envType: "development" }).id).toBe("local");
		expect(camp("aws", { envType: "aws" }).id).toBe("aws");
	});

	it("does not strip a provider word that is not a suffix", () => {
		expect(camp("aws-prod", { envType: "aws-prod" }).id).toBe("aws-prod");
		expect(camp("production", { envType: "production" }).id).toBe("production");
	});
});

describe("camp() — explicit envType", () => {
	it.each([
		["prod", "production"],
		["dev", "development"],
		["pr-42", "pr-42"],
		["yard/custom", "custom"],
	])("infers the environment type for %s", (name, expected) => {
		expect(camp(name).envType).toBe(expected);
		expect(camp(name, {}).envType).toBe(expected);
	});
	it.each(["", " \t", null, 7])(
		"refuses an invalid environment type %j",
		(value) => {
			expect(() => camp("prod", { envType: value })).toThrow(/envType/);
		},
	);
	it("keeps the declared type, including custom types and qualified Camp names", () => {
		expect(camp("yard/prod", { envType: "ephemeral" }).envType).toBe(
			"ephemeral",
		);
		expect(camp("dev", { envType: "canary" }).envType).toBe("canary");
	});
});

describe("camp() — tier", () => {
	it("accepts every named tier and omits the field when absent", () => {
		for (const tier of Object.values(CAMP_TIERS)) {
			expect(camp("prod", { envType: "production", tier }).tier, tier).toBe(
				tier,
			);
		}
		expect(Object.values(CAMP_TIERS)).toEqual([
			"edge",
			"app",
			"data",
			"untrusted",
			"ops",
		]);

		expect(Object.hasOwn(camp("prod", { envType: "production" }), "tier")).toBe(
			false,
		);
	});
});

describe("camp() — provider neutrality", () => {
	it("refuses a provider-specific label", () => {
		for (const key of ["provider", "providerId", "resolverId", "ProviderId"]) {
			expectMigrationRefusal(
				() =>
					camp("prod", {
						envType: "production",
						labels: { [key]: "aws" },
					} as never),
				/provider-specific label forbidden/u,
			);
		}
	});

	it("refuses every provider account identifier as a property key", () => {
		for (const key of [
			"provider",
			"providerId",
			"subscriptionId",
			"accountId",
			"projectId",
			"resourceGroup",
			"SUBSCRIPTIONID",
		]) {
			expectMigrationRefusal(
				() =>
					camp("prod", {
						envType: "production",
						resourceMappings: [
							{ selector: { resourceName: "db" }, properties: { [key]: "x" } },
						],
					} as never),
				/provider-specific property key forbidden/u,
			);
		}
	});

	it("drops resolverId from properties instead of refusing it", () => {
		const result = camp("prod", {
			envType: "production",
			resourceMappings: [
				{
					selector: { resourceName: "db" },
					resolverId: "sqlite",
					properties: { resolverId: "postgres", size: "small" },
				},
			],
		} as never);
		expect(result.resourceMappings[0]?.resolverId).toBe("sqlite");
		expect(result.resourceMappings[0]?.properties).toEqual({ size: "small" });
	});
});

describe("camp() — canonicalization", () => {
	it("sorts, de-duplicates and drops empties from require and prefer", () => {
		const result = camp("prod", {
			envType: "production",
			require: ["b", "a", "b", "", "c"],
			prefer: ["z", "y", "y"],
		} as never);
		expect(result.require).toEqual(["a", "b", "c"]);
		expect(result.prefer).toEqual(["y", "z"]);
	});

	it("sorts label keys", () => {
		const result = camp("prod", {
			envType: "production",
			labels: { zeta: "1", alpha: "2" },
		});
		expect(Object.keys(result.labels)).toEqual(["alpha", "zeta"]);
	});

	it("produces an identical Camp regardless of authoring order", () => {
		const a = camp("prod", {
			envType: "production",
			require: ["b", "a"],
			labels: { z: "1", a: "2" },
			prefer: ["q"],
		});
		const b = camp("prod", {
			envType: "production",
			prefer: ["q"],
			labels: { a: "2", z: "1" },
			require: ["a", "b"],
		});
		expect(JSON.stringify(a)).toBe(JSON.stringify(b));
	});
});

describe("camp() — runtime requirements", () => {
	it("prefers an explicit runtimeRequirements list", () => {
		expect(
			camp("prod", {
				envType: "production",
				runtimeRequirements: ["wasm", "node"],
			} as never).runtimeRequirements,
		).toEqual(["node", "wasm"]);
	});
});

describe("camp() — resolver config", () => {
	it("defaults to the shared empty config", () => {
		const result = camp("prod", { envType: "production" });
		expect(result.resolverConfig.pins).toEqual([]);
		expect(result.resolverConfig.require).toEqual([]);
		expect(result.resolverConfig.properties).toEqual({});
	});

	it("parses pins and canonicalizes the rest", () => {
		const result = camp("prod", {
			envType: "production",
			resolverConfig: {
				pins: [{ slot: "kv", resolverId: "sqlite" }],
				require: ["b", "a"],
				properties: { z: 1, a: 2 },
				labels: { team: "core" },
			},
		} as never);
		expect(result.resolverConfig.pins).toEqual([
			{ slot: "kv", resolverId: "sqlite" },
		]);
		expect(result.resolverConfig.require).toEqual(["a", "b"]);
		expect(Object.keys(result.resolverConfig.properties)).toEqual(["a", "z"]);
	});

	it("keeps prototype member names from parsed input as data", () => {
		const result = camp("prod", {
			envType: "production",
			labels: JSON.parse('{"__proto__":"team"}'),
			resolverConfig: {
				properties: JSON.parse(
					'{"__proto__":{"size":"small"},"constructor":1}',
				),
			},
		});
		const { properties } = result.resolverConfig;
		expect(Object.keys(properties)).toEqual(["__proto__", "constructor"]);
		expect(
			Object.getOwnPropertyDescriptor(properties, "__proto__")?.value,
		).toEqual({ size: "small" });
		expect(
			Object.getOwnPropertyDescriptor(result.labels, "__proto__")?.value,
		).toBe("team");
	});

	it("refuses a pin with an empty half", () => {
		for (const pin of [
			{ slot: "kv", resolverId: "" },
			{ slot: "", resolverId: "sqlite" },
		]) {
			expect(() =>
				camp("prod", {
					envType: "production",
					resolverConfig: { pins: [pin] },
				}),
			).toThrowError(/resolver pin requires slot and resolverId/u);
		}
	});

	it("refuses two pins for the same slot", () => {
		expect(() =>
			camp("prod", {
				envType: "production",
				resolverConfig: {
					pins: [
						{ slot: "kv", resolverId: "sqlite" },
						{ slot: "kv", resolverId: "redis" },
					],
				},
			} as never),
		).toThrowError(/duplicate resolver pin slot: kv/u);
	});

	it("refuses a property value that is not JSON-safe", () => {
		expect(() =>
			camp("prod", {
				envType: "production",
				resolverConfig: { properties: { fn: () => 1 } },
			} as never),
		).toThrowError(/must be JSON-safe/u);
	});

	it("keeps nested JSON property values, canonicalizing objects at depth", () => {
		const result = camp("prod", {
			envType: "production",
			resolverConfig: {
				properties: {
					nested: { z: 1, a: [true, null, "s"] },
				},
			},
		} as never);
		expect(
			Object.keys(result.resolverConfig.properties.nested as object),
		).toEqual(["a", "z"]);
	});
});

describe("camp() — resource mappings", () => {
	it("canonicalizes each rule and freezes it", () => {
		const result = camp("prod", {
			envType: "production",
			resourceMappings: [
				{
					selector: { resourceKind: "kv" },
					definitionId: "def-1",
					className: "kv",
					require: ["b", "a"],
					prefer: ["y"],
					properties: { z: 1, a: 2 },
				},
			],
		} as never);
		const rule = result.resourceMappings[0];
		expect(rule?.require).toEqual(["a", "b"]);
		expect(rule?.definitionId).toBe("def-1");
		expect(rule?.className).toBe("kv");
		expect(Object.isFrozen(rule)).toBe(true);
	});

	it("omits optional rule fields that were not supplied", () => {
		const rule = camp("prod", {
			envType: "production",
			resourceMappings: [{ selector: {} }],
		} as never).resourceMappings[0];
		expect(Object.hasOwn(rule ?? {}, "definitionId")).toBe(false);
		expect(Object.hasOwn(rule ?? {}, "className")).toBe(false);
	});
});

describe("attachCampToYard", () => {
	it("preserves logical identity when moving a current placement", () => {
		const original = attachCampToYard(camp("prod", { envType: "production" }), {
			yardId: "eu",
			providerId: "aws",
		});
		const moved = attachCampToYard(original, {
			yardId: "west",
			providerId: "gcp",
		});
		expect(moved.id).toBe("west/prod");
		expect(moved.logicalId).toBe(original.logicalId);
		expect(moved.derivedProviderId).toBe("gcp");
		const { placementDeclaration: _removed, ...invalid } = original;
		expect(() =>
			attachCampToYard(invalid, { yardId: "eu", providerId: "aws" }),
		).toThrow(/provider-neutral declaration/);
	});

	it("namespaces identity under the Yard and derives the provider", () => {
		const attached = attachCampToYard(camp("prod", { envType: "production" }), {
			yardId: "eu",
			providerId: "aws",
		});
		expect(attached.id).toBe("eu/prod");
		expect(attached.name).toBe("eu/prod");
		expect(attached.derivedProviderId).toBe("aws");
		expect(attached.enclosingYardId).toBe("eu");
		expect(Object.isFrozen(attached)).toBe(true);
	});

	it("preserves canonical identities when an imported Yard names its provider", () => {
		const yard = { yardId: "west", providerId: "cooperative" };
		expect(attachCampToYard(camp("prod--cooperative"), yard).id).toBe(
			"west/prod",
		);
		expect(attachCampToYard(camp("prod-other"), yard).id).toBe(
			"west/prod-other",
		);
	});

	it("is idempotent for the same provider", () => {
		const once = attachCampToYard(camp("prod", { envType: "production" }), {
			yardId: "eu",
			providerId: "aws",
		});
		expect(attachCampToYard(once, { yardId: "eu", providerId: "aws" })).toEqual(
			once,
		);
	});

	it("refuses a provider that disagrees with one already derived", () => {
		const attached = attachCampToYard(camp("prod", { envType: "production" }), {
			yardId: "eu",
			providerId: "aws",
		});
		const moved = attachCampToYard(attached, {
			yardId: "us",
			providerId: "gcp",
		});
		expect(moved).toMatchObject({
			id: "us/prod",
			logicalId: "eu/eu/prod",
			enclosingYardId: "us",
			derivedProviderId: "gcp",
		});
		expect(attached).toMatchObject({
			id: "eu/prod",
			logicalId: "eu/eu/prod",
			enclosingYardId: "eu",
			derivedProviderId: "aws",
		});
		expect(() =>
			attachCampToYard(attached, { yardId: "eu", providerId: "gcp" }),
		).toThrow(/disagrees with Yard provider/u);
	});

	it("refuses an empty yardId and an empty providerId", () => {
		expect(() =>
			attachCampToYard(camp("prod", { envType: "production" }), {
				yardId: "",
				providerId: "aws",
			}),
		).toThrowError(/yard id must be a non-empty string/u);
		expect(() =>
			attachCampToYard(camp("prod", { envType: "production" }), {
				yardId: "eu",
				providerId: "",
			}),
		).toThrowError(/provider id must be a non-empty string/u);
	});

	it("merges resolver config, with the Yard overlay winning per slot", () => {
		const base = camp("prod", {
			envType: "production",
			resolverConfig: {
				pins: [{ slot: "kv", resolverId: "sqlite" }],
				require: ["a"],
				properties: { shared: "camp", campOnly: "1" },
				labels: { team: "core" },
			},
		} as never);
		const attached = attachCampToYard(base, {
			yardId: "eu",
			providerId: "aws",
			resolverConfig: {
				pins: [{ slot: "kv", resolverId: "dynamo" }],
				require: ["b"],
				properties: { shared: "yard" },
				labels: { region: "eu" },
			},
		} as never);
		expect(attached.resolverConfig.pins).toEqual([
			{ slot: "kv", resolverId: "dynamo" },
		]);
		expect(attached.resolverConfig.require).toEqual(["a", "b"]);
		expect(attached.resolverConfig.properties.shared).toBe("yard");
		expect(attached.resolverConfig.properties.campOnly).toBe("1");
		expect(attached.resolverConfig.labels).toEqual({
			region: "eu",
			team: "core",
		});
		expect(
			attachCampToYard(attached, { yardId: "eu", providerId: "aws" }),
		).toEqual(attached);
		const moved = attachCampToYard(attached, {
			yardId: "west",
			providerId: "gcp",
			resolverConfig: {
				pins: [{ slot: "kv", resolverId: "firestore" }],
				properties: { destinationOnly: "yes" },
			},
		});
		expect(moved.resolverConfig.pins).toEqual([
			{ slot: "kv", resolverId: "firestore" },
		]);
		expect(moved.resolverConfig.properties).toEqual({
			shared: "camp",
			campOnly: "1",
			destinationOnly: "yes",
		});
		expect(moved.resolverConfig.require).toEqual(["a"]);
		expect(moved.resolverConfig.labels).toEqual({ team: "core" });
	});

	it("keeps the Camp's mappings when the Yard supplies none", () => {
		const base = camp("prod", {
			envType: "production",
			resourceMappings: [{ selector: { resourceKind: "kv" } }],
		} as never);
		const attached = attachCampToYard(base, {
			yardId: "eu",
			providerId: "aws",
		});
		expect(attached.resourceMappings).toEqual(base.resourceMappings);
	});

	it("replaces the Camp's mappings when the Yard supplies its own", () => {
		const attached = attachCampToYard(
			camp("prod", {
				envType: "production",
				resourceMappings: [{ selector: { resourceKind: "kv" } }],
			} as never),
			{
				yardId: "eu",
				providerId: "aws",
				resourceMappings: [{ selector: { resourceName: "db" } }],
			} as never,
		);
		expect(attached.resourceMappings).toHaveLength(1);
		expect(attached.resourceMappings[0]?.selector).toEqual({
			resourceName: "db",
		});
	});
});

describe("withResolvers", () => {
	it("appends pins to an existing config", () => {
		const result = withResolvers(camp("prod", { envType: "production" }), {
			kv: "sqlite",
			blob: "fs",
		});
		expect(result.resolverConfig.pins).toEqual([
			{ slot: "kv", resolverId: "sqlite" },
			{ slot: "blob", resolverId: "fs" },
		]);
		expect(Object.isFrozen(result)).toBe(true);
	});

	it("refuses a pin that collides with one already present", () => {
		const base = camp("prod", {
			envType: "production",
			resolverConfig: { pins: [{ slot: "kv", resolverId: "sqlite" }] },
		} as never);
		expect(() => withResolvers(base, { kv: "redis" })).toThrowError(
			/duplicate resolver pin slot: kv/u,
		);
	});

	it("leaves the original Camp untouched", () => {
		const base = camp("prod", { envType: "production" });
		withResolvers(base, { kv: "sqlite" });
		expect(base.resolverConfig.pins).toEqual([]);
	});
});

describe("campToContract", () => {
	it("reduces a Camp to its portable shape", () => {
		const shape = campToContract(
			camp("prod", {
				envType: "production",
				require: ["a"],
				labels: { team: "core" },
			}),
		);
		expect(shape).toEqual({
			id: "prod",
			env: "prod",
			envType: "production",
			require: ["a"],
			prefer: [],
			labels: { team: "core" },
			runtimeRequirements: [],
		});
		expect(Object.hasOwn(shape, "derivedProviderId")).toBe(false);
		expect(Object.hasOwn(shape, "resolverConfig")).toBe(false);
		expect(Object.isFrozen(shape)).toBe(true);
	});

	it("uses the local id for an attached Camp", () => {
		const attached = attachCampToYard(camp("prod", { envType: "production" }), {
			yardId: "eu",
			providerId: "aws",
		});

		expect(campToContract(attached).id).toBe("prod");
	});
});
