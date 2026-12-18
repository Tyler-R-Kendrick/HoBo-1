import { isProviderYard } from "@hobo/yards";
import { describe, expect, it } from "vitest";
import {
	buildDeploymentOffer,
	type CompileRecipeInput,
	canonicalOfferBytes,
	compileRecipe,
	parseSolutionRecipe,
	type RecipeCompilationAccepted,
	type SolutionRecipe,
} from "../src/index.js";
import { findStandardRecipe, STANDARD_SOLUTION_RECIPES } from "./catalog.js";
import {
	CATALOG,
	CATALOG_DIGEST,
	CHEAP_INCOMPATIBLE_CANDIDATE,
	catalogDigestOf,
	compileInputFor,
	EVIDENCE,
	NOW,
	PROFILE_REGISTRY_DIGEST,
	requestForRecipe,
	SIGNER,
} from "./fixtures.js";

function requireRecipe(id: string): SolutionRecipe {
	const recipe = findStandardRecipe(id);
	if (recipe === undefined) throw new Error(`missing fixture recipe ${id}`);
	return recipe;
}

const sqlApi = requireRecipe("recipe.cloudflare-neon.portable-sql-api/v1");

function accepted(input: CompileRecipeInput): RecipeCompilationAccepted {
	const compilation = compileRecipe(input);
	if (!compilation.ok) {
		throw new Error(
			compilation.rejections.map((rejection) => rejection.detail).join(" | "),
		);
	}
	return compilation;
}

function digestsOf(input: CompileRecipeInput): readonly string[] {
	const compilation = accepted(input);
	return [compilation.topologyDigest, compilation.resolutionDigest];
}

type JsonObject = { readonly [key: string]: JsonValue };
type JsonValue = string | number | boolean | null | JsonValue[] | JsonObject;

function isJsonObject(value: JsonValue): value is JsonObject {
	return (
		value !== null &&
		Object.prototype.toString.call(value) === "[object Object]"
	);
}

function reverseKeyOrder(value: JsonValue): JsonValue {
	if (isProviderYard(value)) return value;
	if (Array.isArray(value)) return value.map(reverseKeyOrder);
	if (isJsonObject(value)) {
		const rebuilt: { [key: string]: JsonValue } = Object.create(null);
		for (const [key, member] of Object.entries(value).reverse()) {
			rebuilt[key] = reverseKeyOrder(member);
		}
		return rebuilt;
	}
	return value;
}

function withReversedKeys<T>(value: T): T {
	const json = value as JsonValue;
	const reversed = reverseKeyOrder(json);
	return reversed as T;
}

describe("determinism", () => {
	it("produces identical digests when compiled repeatedly", () => {
		const input = compileInputFor(sqlApi);
		expect(digestsOf(input)).toEqual(digestsOf(input));
		expect(digestsOf(compileInputFor(sqlApi))).toEqual(digestsOf(input));
	});

	it("ignores catalog registration order", () => {
		const baseline = digestsOf(compileInputFor(sqlApi));
		const reversed = [...CATALOG].reverse();
		expect(
			digestsOf(
				compileInputFor(sqlApi, {
					catalog: reversed,
					catalogDigest: catalogDigestOf(reversed),
				}),
			),
		).toEqual(baseline);
	});

	it("ignores evidence order", () => {
		const baseline = digestsOf(compileInputFor(sqlApi));
		expect(
			digestsOf(compileInputFor(sqlApi, { evidence: [...EVIDENCE].reverse() })),
		).toEqual(baseline);
	});

	it("ignores the order Yards, placements, and edges were declared in", () => {
		const shuffled = parseSolutionRecipe({
			...sqlApi,
			yards: [...sqlApi.yards].reverse(),
			placements: [...sqlApi.placements].reverse(),
			edges: [...sqlApi.edges].reverse(),
		});
		expect(digestsOf(compileInputFor(shuffled))).toEqual(
			digestsOf(compileInputFor(sqlApi)),
		);
	});

	it("ignores object key order in the recipe, request, and catalog", () => {
		const baseline = digestsOf(compileInputFor(sqlApi));
		const recipe = parseSolutionRecipe(withReversedKeys(sqlApi));
		const catalog = withReversedKeys(CATALOG);
		expect(
			digestsOf(
				compileInputFor(recipe, {
					request: withReversedKeys(requestForRecipe(sqlApi)),
					catalog,
					catalogDigest: catalogDigestOf(catalog),
				}),
			),
		).toEqual(baseline);
	});

	it("recompiles cloned evidence to the same bytes with the original imported Yards", () => {
		const baseline = compileInputFor(sqlApi);
		const cloned: CompileRecipeInput = {
			...baseline,
			recipe: parseSolutionRecipe(baseline.recipe),
			request: structuredClone(baseline.request),
			catalog: structuredClone(baseline.catalog),
			evidence: structuredClone(baseline.evidence),
			policy: structuredClone(baseline.policy),
		};
		expect(digestsOf(cloned)).toEqual(digestsOf(baseline));
	});

	it("ignores an unrelated catalog addition", () => {
		const baseline = accepted(compileInputFor(sqlApi));
		const widened = [...CATALOG, CHEAP_INCOMPATIBLE_CANDIDATE];
		const after = accepted(
			compileInputFor(sqlApi, {
				catalog: widened,
				catalogDigest: catalogDigestOf(widened),
			}),
		);
		expect(after.topologyDigest).toBe(baseline.topologyDigest);
		expect(after.resolutionDigest).toBe(baseline.resolutionDigest);
		expect(catalogDigestOf(widened)).not.toBe(CATALOG_DIGEST);
	});

	it("emits identical offer bytes for an unchanged compilation", () => {
		const build = (): string => {
			const compilation = accepted(compileInputFor(sqlApi));
			return canonicalOfferBytes(
				buildDeploymentOffer({
					compilation,
					recipe: sqlApi,
					request: requestForRecipe(sqlApi),
					catalogDigest: CATALOG_DIGEST,
					profileRegistryDigest: PROFILE_REGISTRY_DIGEST,
					issuedAtMs: NOW,
					signer: SIGNER,
				}),
			);
		};
		expect(build()).toBe(build());
	});

	it("holds for every first-party recipe at once", () => {
		for (const recipe of STANDARD_SOLUTION_RECIPES) {
			const baseline = digestsOf(compileInputFor(recipe));
			const shuffled = parseSolutionRecipe({
				...recipe,
				yards: [...recipe.yards].reverse(),
				placements: [...recipe.placements].reverse(),
				edges: [...recipe.edges].reverse(),
			});
			const catalog = [...CATALOG].reverse();
			expect(
				digestsOf(
					compileInputFor(shuffled, {
						request: withReversedKeys(requestForRecipe(recipe)),
						catalog,
						catalogDigest: catalogDigestOf(catalog),
						evidence: [...EVIDENCE].reverse(),
					}),
				),
			).toEqual(baseline);
		}
	});
});
