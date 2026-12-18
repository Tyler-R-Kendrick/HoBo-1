import { parseObservationPage } from "@hobo/mcp/observations";
import { describe, expect, it } from "vitest";

describe("@hobo/mcp/observations", () => {
	it("parses an observation page with the CUE-generated parser", () => {
		const page = parseObservationPage({
			schemaVersion: "hobo.observations/v1",
			source: "monitoring-health",
			rows: [],
			complete: true,
		});
		expect(page.source).toBe("monitoring-health");
	});

	it("rejects a page from an unknown source", () => {
		expect(() =>
			parseObservationPage({
				schemaVersion: "hobo.observations/v1",
				source: "monitoring-everything",
				rows: [],
				complete: true,
			}),
		).toThrow();
	});
});
