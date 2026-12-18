import { describe, expect, it } from "vitest";
import { createMemoryMigrationJournal } from "../src/facts.js";

describe("route and migration journal boundaries", () => {
	it("accepts route facts only in a route stream and rejects credentials", () => {
		const journal = createMemoryMigrationJournal();
		const key = `trails-route:${"a".repeat(64)}`;
		const initialized = {
			type: "trails.RouteInitialized",
			data: { scope: { tenant: "t" }, source: { yard: "y" } },
		};
		expect(() => journal.append("migration", initialized, 0)).toThrow();
		journal.append(key, initialized, 0);
		expect(journal.load(key)).toEqual([initialized]);
		expect(() =>
			journal.append(
				key,
				{
					type: "migration.Failed",
					data: { migrationId: key, reason: "no", failedAt: "now" },
				},
				1,
			),
		).toThrow();
		expect(() =>
			journal.append(
				key,
				{
					type: "trails.RouteGeneration",
					data: {
						generation: 1,
						migrationId: "m",
						source: { fenceToken: "secret" },
						target: {},
					},
				},
				1,
			),
		).toThrow();
	});
});
