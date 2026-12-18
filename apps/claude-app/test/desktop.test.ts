import { parseWidgetView } from "@hobo/ui-widgets";
import { expect, it } from "vitest";
import { collectAlerts, deployHealth } from "../src/index.js";

const widgets = [
	{ id: "health", source: "monitoring-health", title: "Service health" },
	{ id: "releases", source: "monitoring-releases", title: "Deployments" },
	{ id: "logs", source: "monitoring-logs", title: "Logs" },
];

function view(tone: "ok" | "error", labels: readonly string[] = []) {
	return parseWidgetView({
		observedAtMs: 1,
		tone,
		headline: `${labels.length} rows`,
		items: labels.map((label) => ({ label, detail: "#1", tone: "error" })),
	});
}

it("shows the worst deploy tone in the menu bar", () => {
	expect(deployHealth(widgets, new Map()).title).toBe("HoBo");
	const views = new Map([
		["health", view("ok")],
		["releases", view("error", ["deploy failed"])],
		["logs", view("error")],
	]);
	expect(deployHealth(widgets, views)).toEqual({
		title: "HoBo down",
		toolTip: "Service health: 0 rows · Deployments: 1 rows",
	});
});

it("alerts once for each new failure after the first reading", () => {
	const first = collectAlerts(
		new Map(),
		widgets,
		new Map([["releases", view("error", ["deploy failed"])]]),
	);
	expect(first.alerts).toEqual([]);
	const second = collectAlerts(
		first.seen,
		widgets,
		new Map([["releases", view("error", ["deploy failed", "rollout failed"])]]),
	);
	expect(second.alerts).toEqual(["Deployments: rollout failed #1"]);
	const third = collectAlerts(
		second.seen,
		widgets,
		new Map([
			["releases", view("error", ["deploy failed", "rollout failed"])],
			["logs", view("error", ["noise"])],
		]),
	);
	expect(third.alerts).toEqual([]);
});
