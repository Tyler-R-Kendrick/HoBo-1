import { describe, expect, it } from "vitest";
import { declarePrismaPostgresStack } from "../src/alchemy.js";

describe("@hobo/data-prisma-postgres/alchemy", () => {
	it("builds a stage-aware Prisma Postgres program", () => {
		expect(
			declarePrismaPostgresStack({
				projectId: "HoboPrisma",
				databaseId: "HoboPrismaDb",
				stage: "staging",
			}),
		).toBeDefined();
	});

	it("rejects an invalid stage name", () => {
		expect(() =>
			declarePrismaPostgresStack({
				projectId: "HoboPrisma",
				databaseId: "HoboPrismaDb",
				stage: "Not A Stage",
			}),
		).toThrow();
	});
});
