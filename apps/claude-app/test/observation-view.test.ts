import { parseObservationPage } from "@hobo/mcp/observations";
import { expect, it } from "vitest";
import { observationView } from "../src/index.js";

const page = parseObservationPage({
	schemaVersion: "hobo.observations/v1",
	source: "monitoring-health",
	rows: [
		{
			seq: 1,
			observedAtMs: 1000,
			evidence: "a".repeat(64),
			state: "healthy",
			metric: "health",
		},
		{
			seq: 2,
			observedAtMs: 2000,
			evidence: "b".repeat(64),
			state: "unhealthy",
			metric: "errors",
			amount: 3,
			unit: "requests",
		},
	],
	complete: true,
});

it("summarizes an observation page as a widget view with its worst tone", () => {
	expect(observationView(page, 9000)).toEqual({
		observedAtMs: 2000,
		tone: "error",
		headline: "1 healthy · 1 unhealthy",
		value: 3,
		unit: "requests",
		points: [3],
		items: [
			{ label: "Healthy", detail: "health", tone: "ok" },
			{
				label: "Unhealthy",
				detail: "errors · 3 requests",
				tone: "error",
			},
		],
	});
});

it("dates an empty page by when it was received", () => {
	const empty = parseObservationPage({
		schemaVersion: "hobo.observations/v1",
		source: "monitoring-alerts",
		rows: [],
		complete: true,
	});
	expect(observationView(empty, 9000)).toMatchObject({
		observedAtMs: 9000,
		tone: "neutral",
		headline: "No observations",
		value: 0,
	});
});
