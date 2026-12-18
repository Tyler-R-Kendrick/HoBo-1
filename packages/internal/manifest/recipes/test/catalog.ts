import { STANDARD_RECIPE_TERMS } from "@hobo/cloud-defaults/deployment-recipes";
import { registerProviderYard } from "@hobo/yards";
import { composeYard } from "@hobo/yards/catalog";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { createRecipeCatalog, type RecipeTermsInput } from "../src/index.js";

export function fixtureYard(
	name: string,
	provider: string,
	products: Readonly<Record<string, string>>,
) {
	const catalog = composeYard(name, { provider, regions: [], bindings: [] });
	const mappings = Object.fromEntries(
		Object.entries(products).map(([primitive, productDefinitionId]) => [
			primitive,
			{
				productDefinitionId,
				build: () =>
					Effect.die("recipe planning must not provision test resources"),
			},
		]),
	);
	return registerProviderYard(catalog, {
		mappings,
		providers: () => Layer.empty,
	});
}
function fixtureRecipe(terms: RecipeTermsInput) {
	const yards = terms.yards.map((term) => ({
		...term,
		yard: fixtureYard(
			term.yardId,
			term.providerId,
			Object.fromEntries(
				terms.placements
					.filter((row) => row.yardId === term.yardId)
					.map((row) => [row.primitive, row.productDefinitionId]),
			),
		),
	}));
	return {
		...terms,
		yards,
		placements: terms.placements.map((row) => {
			const yard = yards.find((entry) => entry.yardId === row.yardId)?.yard;
			if (!yard) throw new Error("unknown fixture yard");
			return { ...row, yard };
		}),
	};
}
export const { find: findStandardRecipe, recipes: STANDARD_SOLUTION_RECIPES } =
	createRecipeCatalog(STANDARD_RECIPE_TERMS.map(fixtureRecipe));
