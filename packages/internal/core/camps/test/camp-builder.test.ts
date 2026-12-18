/* oxlint-disable anti-slop/no-shape-in-symbol-names, anti-slop/no-unknown-returns, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-unsafe-dictionary-type -- SAFETY: test helpers intentionally inspect controlled Camp builder fixtures. */
import { describe, expect, it } from "vitest";

import {
	attachCampToYard,
	camp,
	campToContract,
	withResolvers,
} from "../src/camp.js";

describe("naming a camp", () => {
	it("builds one from a name alone", () => {
		const built = camp("staging", { envType: "staging" });
		expect(built.kind).toBe("camp");
		expect(built.id).toBe("staging");
	});

	it("refuses an empty name", () => {
		expect(() => camp("", { envType: "development" })).toThrow(
			/camp name must be a non-empty string/u,
		);
	});

	it("takes the last path segment as the environment", () => {
		expect(camp("acme/prod").env).toBe("prod");
	});

	it("keeps the unplaced environment name", () => {
		expect(camp("checkout-coop").id).toBe("checkout-coop");
	});

	it("keeps a name that is only a provider word", () => {
		expect(camp("local", { envType: "development" }).id).toBe("local");
	});

	it("does not strip a provider word from the middle of a name", () => {
		expect(camp("aws-migration", { envType: "aws-migration" }).id).toBe(
			"aws-migration",
		);
	});
});

describe("the tier is stated, never inferred", () => {
	it("accepts each named tier", () => {
		for (const tier of ["edge", "app", "data", "untrusted", "ops"]) {
			expect(camp("seg", { envType: "seg", tier }).tier).toBe(tier);
		}
	});

	it("omits tier entirely when none is given", () => {
		expect("tier" in camp("seg", { envType: "seg" })).toBe(false);
	});

	it("does not infer a tier from a name that contains one", () => {
		expect("tier" in camp("data-migration", { envType: "staging" })).toBe(
			false,
		);
	});
});

describe("refusing to select a provider", () => {
	it("refuses a provider-specific label", () => {
		expect(() =>
			camp("seg", { envType: "seg", labels: { provider: "aws" } }),
		).toThrow(/provider-specific label forbidden/u);
	});

	for (const key of ["provider", "providerId", "resolverId", "PROVIDER"]) {
		it(`refuses the label ${key} regardless of case`, () => {
			expect(() =>
				camp("seg", { envType: "seg", labels: { [key]: "aws" } }),
			).toThrow(/label forbidden/u);
		});
	}
});

describe("canonicalising the lists", () => {
	it("sorts and dedupes require", () => {
		expect(
			camp("seg", { envType: "seg", require: ["b", "a", "b"] }).require,
		).toEqual(["a", "b"]);
	});

	it("sorts and dedupes prefer the same way", () => {
		expect(
			camp("seg", { envType: "seg", prefer: ["z", "a", "z"] }).prefer,
		).toEqual(["a", "z"]);
	});

	it("drops empty strings rather than carrying a nameless requirement", () => {
		expect(camp("seg", { envType: "seg", require: ["", "a"] }).require).toEqual(
			["a"],
		);
	});

	it("sorts label keys", () => {
		expect(
			Object.keys(
				camp("seg", { envType: "seg", labels: { z: "1", a: "2" } }).labels,
			),
		).toEqual(["a", "z"]);
	});
});

describe("freezing", () => {
	it("freezes the camp itself", () => {
		const built = camp("seg", { envType: "seg" });
		expect(Object.isFrozen(built)).toBe(true);
	});

	it("freezes the nested lists too", () => {
		const built = camp("seg", { envType: "seg", require: ["a"] });
		expect(Object.isFrozen(built.require)).toBe(true);
		expect(Object.isFrozen(built.labels)).toBe(true);
	});
});

describe("attaching a camp to a yard", () => {
	it("namespaces the id under the yard", () => {
		const attached = attachCampToYard(
			camp("checkout", { envType: "checkout" }),
			{
				yardId: "acme",
				providerId: "aws",
			},
		);
		expect(attached.id).toBe("acme/checkout");
		expect(attached.name).toBe("acme/checkout");
	});

	it("derives the provider from the yard", () => {
		const attached = attachCampToYard(
			camp("checkout", { envType: "checkout" }),
			{
				yardId: "acme",
				providerId: "aws",
			},
		);
		expect(attached.derivedProviderId).toBe("aws");
		expect(attached.enclosingYardId).toBe("acme");
	});

	it("refuses an empty yard id", () => {
		expect(() =>
			attachCampToYard(camp("c", { envType: "c" }), {
				yardId: "",
				providerId: "aws",
			}),
		).toThrow(/yard id must be a non-empty string/u);
	});

	it("refuses an empty provider id", () => {
		expect(() =>
			attachCampToYard(camp("c", { envType: "c" }), {
				yardId: "acme",
				providerId: "",
			}),
		).toThrow(/provider id must be a non-empty string/u);
	});

	it("refuses to re-attach under a different provider", () => {
		const attached = attachCampToYard(camp("c", { envType: "c" }), {
			yardId: "acme",
			providerId: "aws",
		});
		expect(() =>
			attachCampToYard(attached, { yardId: "acme", providerId: "gcp" }),
		).toThrow(/disagrees with Yard provider/u);
	});

	it("allows re-attaching under the same provider", () => {
		const attached = attachCampToYard(camp("c", { envType: "c" }), {
			yardId: "acme",
			providerId: "aws",
		});
		expect(() =>
			attachCampToYard(attached, { yardId: "acme", providerId: "aws" }),
		).not.toThrow();
	});

	it("keeps the camp's own mappings when the yard supplies none", () => {
		const built = camp("c", {
			envType: "c",
			resourceMappings: [{ selector: { resourceName: "db" } }],
		} as never);
		const attached = attachCampToYard(built, {
			yardId: "acme",
			providerId: "aws",
		});
		expect(attached.resourceMappings).toHaveLength(1);
	});

	it("replaces the mappings when the yard supplies them", () => {
		const built = camp("c", {
			envType: "c",
			resourceMappings: [{ selector: { resourceName: "db" } }],
		} as never);
		const attached = attachCampToYard(built, {
			yardId: "acme",
			providerId: "aws",
			resourceMappings: [],
		});
		expect(attached.resourceMappings).toEqual([]);
	});

	it("freezes the attached camp", () => {
		const attached = attachCampToYard(camp("c", { envType: "c" }), {
			yardId: "acme",
			providerId: "aws",
		});
		expect(Object.isFrozen(attached)).toBe(true);
	});
});

describe("resolver pins", () => {
	it("adds a pin", () => {
		const pinned = withResolvers(camp("c", { envType: "c" }), {
			db: "postgres",
		});
		expect(pinned.resolverConfig.pins).toEqual([
			{ slot: "db", resolverId: "postgres" },
		]);
	});

	it("refuses two pins for one slot", () => {
		const pinned = withResolvers(camp("c", { envType: "c" }), {
			db: "postgres",
		});
		expect(() => withResolvers(pinned, { db: "mysql" })).toThrow(
			/duplicate resolver pin slot: db/u,
		);
	});

	it("allows pinning a second, different slot", () => {
		const pinned = withResolvers(camp("c", { envType: "c" }), {
			db: "postgres",
		});
		expect(
			withResolvers(pinned, { cache: "redis" }).resolverConfig.pins,
		).toHaveLength(2);
	});

	it("refuses a pin with no resolver id", () => {
		expect(() =>
			camp("c", {
				envType: "c",
				resolverConfig: { pins: [{ slot: "db" }] },
			} as never),
		).toThrow(/requires slot and resolverId/u);
	});

	it("refuses a pin with no slot", () => {
		expect(() =>
			camp("c", {
				envType: "c",
				resolverConfig: { pins: [{ resolverId: "postgres" }] },
			} as never),
		).toThrow(/requires slot and resolverId/u);
	});

	it("refuses duplicate slots declared at construction", () => {
		expect(() =>
			camp("c", {
				envType: "c",
				resolverConfig: {
					pins: [
						{ slot: "db", resolverId: "a" },
						{ slot: "db", resolverId: "b" },
					],
				},
			} as never),
		).toThrow(/duplicate resolver pin slot/u);
	});
});

describe("the public shape", () => {
	it("strips the yard namespace back off the id", () => {
		const attached = attachCampToYard(
			camp("checkout", { envType: "checkout" }),
			{
				yardId: "acme",
				providerId: "aws",
			},
		);
		expect(campToContract(attached).id).toBe("checkout");
	});

	it("leaves an unattached id alone", () => {
		expect(campToContract(camp("checkout", { envType: "checkout" })).id).toBe(
			"checkout",
		);
	});

	it("does not expose the derived provider", () => {
		const attached = attachCampToYard(
			camp("checkout", { envType: "checkout" }),
			{
				yardId: "acme",
				providerId: "aws",
			},
		);
		const shape = campToContract(attached) as Record<string, unknown>;
		expect(shape.derivedProviderId).toBeUndefined();
		expect(shape.resolverConfig).toBeUndefined();
	});

	it("is frozen", () => {
		expect(Object.isFrozen(campToContract(camp("c", { envType: "c" })))).toBe(
			true,
		);
	});
});
