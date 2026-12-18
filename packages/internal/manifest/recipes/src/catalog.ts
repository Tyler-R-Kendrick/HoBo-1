import {
	parseSolutionRecipe,
	SolutionRecipeError,
	type SolutionRecipeInput,
} from "./recipe.js";

export function createRecipeCatalog(inputs: readonly SolutionRecipeInput[]) {
	const recipes = Object.freeze(
		inputs.map(parseSolutionRecipe).sort((a, b) => a.id.localeCompare(b.id)),
	);
	for (const [index, recipe] of recipes.entries()) {
		if (index && recipes[index - 1]?.id === recipe.id)
			throw new SolutionRecipeError(recipe.id, "duplicate configured recipe");
	}
	return {
		recipes,
		find: (id: string) => recipes.find((recipe) => recipe.id === id),
	};
}
