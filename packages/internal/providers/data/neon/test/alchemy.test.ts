import { describe, expect, it } from "vitest";
import { declareNeonPostgresStack } from "../src/alchemy.js";

describe("@hobo/data-neon/alchemy", () => {
	it("builds a stage-aware Neon Postgres program", () => {
		expect(
			declareNeonPostgresStack({
				projectId: "HoboNeon",
				branchId: "HoboNeonBranch",
				stage: "staging",
				migrations: "./migrations",
				roleId: "HoboNeonRole",
			}),
		).toBeDefined();
	});

	it("rejects an invalid stage name", () => {
		expect(() =>
			declareNeonPostgresStack({
				projectId: "HoboNeon",
				branchId: "HoboNeonBranch",
				stage: "Not A Stage",
				migrations: "./migrations",
				roleId: "HoboNeonRole",
			}),
		).toThrow();
	});
});
