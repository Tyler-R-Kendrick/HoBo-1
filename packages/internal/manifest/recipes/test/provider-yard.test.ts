import {
	recipeTemplates,
	STANDARD_RECIPE_TERMS,
} from "@hobo/cloud-defaults/deployment-recipes";
import { describe, expect, it } from "vitest";
import {
	compileRecipe,
	parseSolutionRecipe,
	readRecipeTerms,
} from "../src/index.js";
import { fixtureYard } from "./catalog.js";
import { compileInputFor } from "./fixtures.js";

describe("recipe authoring", () => {
	it("uses the same imported Yard to resolve a primitive and rejects an ID-only recipe at both boundaries", () => {
		const legacy = readRecipeTerms(STANDARD_RECIPE_TERMS[6]);
		const data = fixtureYard("sandbox", "neon", {
			data: "neon.claimable-postgres/v1",
		});
		const authored = recipeTemplates.neonSqlSandbox(data);
		const parsed = parseSolutionRecipe(authored);
		expect(parsed.placements[0]?.yard).toBe(data);
		expect(parsed.placements[0]?.productDefinitionId).toBe(
			"neon.claimable-postgres/v1",
		);
		expect(compileRecipe(compileInputFor(parsed)).ok).toBe(true);
		const replay = JSON.parse(JSON.stringify(legacy));
		expect(() => parseSolutionRecipe(replay)).toThrow("imported provider Yard");
		const input = compileInputFor(parsed);
		expect(() => compileRecipe({ ...input, recipe: replay })).toThrow(
			"recipe parsed from imported Yards",
		);
		const duplicateName = fixtureYard("sandbox", "neon", {
			data: "neon.claimable-postgres/v1",
		});
		expect(() =>
			parseSolutionRecipe({
				...authored,
				placements: authored.placements.map((row) => ({
					...row,
					yard: duplicateName,
				})),
			}),
		).toThrow("same imported Yard");
	});
	it("requires the selected Yard to implement the primitive", () => {
		const data = fixtureYard("custom", "neon", { kv: "department.cache/v1" });
		expect(() =>
			parseSolutionRecipe(recipeTemplates.neonSqlSandbox(data)),
		).toThrow("no executable data mapping");
	});
	it("loads the checked-in project recipe using the Cloudflare package's native KV mapping", async () => {
		const file = new URL("../examples/edge-cache.mjs", import.meta.url);
		const project = await import(file.href);
		const parsed = parseSolutionRecipe(project.default[0]);
		expect(parsed.placements[0]?.productDefinitionId).toBe("cloudflare.kv/v1");
		expect(parsed.placements[0]?.yard).toBe(parsed.yards[0]?.yard);
		expect(parsed.placements[0]?.yard.mappings.kv).toBeDefined();
	}, 60_000);
});
