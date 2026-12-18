import { describe, expect, it } from "vitest";
import { declarePlanetscalePostgresStack } from "../src/index.js";

describe("@hobo/data-planetscale", () => {
	it("builds a stage-aware PlanetScale Postgres program", () => {
		expect(
			declarePlanetscalePostgresStack({
				databaseId: "HoboPsDb",
				branchId: "HoboPsBranch",
				stage: "prod",
				clusterSize: "PS_10",
				migrationsDir: "./migrations",
			}),
		).toBeDefined();
	});

	it("rejects an invalid stage name", () => {
		expect(() =>
			declarePlanetscalePostgresStack({
				databaseId: "HoboPsDb",
				branchId: "HoboPsBranch",
				stage: "Not A Stage",
				clusterSize: "PS_10",
				migrationsDir: "./migrations",
			}),
		).toThrow();
	});
});
