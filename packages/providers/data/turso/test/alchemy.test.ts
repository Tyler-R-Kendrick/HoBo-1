import { describe, expect, it } from "vitest";
import {
	declareTursoLibsqlStack,
	declareTursoTenantDatabaseFleet,
} from "../src/alchemy.js";

describe("@hobo/data-turso/alchemy", () => {
	it("builds stage-aware libSQL and tenant fleet programs", () => {
		expect(
			declareTursoLibsqlStack({
				groupId: "HoboTursoGroup",
				databaseId: "HoboTursoDb",
				stage: "prod",
				migrations: "./migrations",
			}),
		).toBeDefined();
		expect(
			declareTursoTenantDatabaseFleet({
				groupId: "TenantGroup",
				tenantIds: ["acme", "globex"],
				migrations: "./migrations",
			}),
		).toBeDefined();
	});

	it("rejects an invalid stage name", () => {
		expect(() =>
			declareTursoLibsqlStack({
				groupId: "HoboTursoGroup",
				databaseId: "HoboTursoDb",
				stage: "Not A Stage",
			}),
		).toThrow();
	});
});
