import { describe, expect, it } from "vitest";
import { compileBindleScheduleGrants } from "../src/bindle-schedule-grants.js";

const graph = {
	bindleName: "shop",
	applicationName: "web",
	resources: {
		web: {
			kind: "web",
			name: "web",
			declaredAllow: [],
			dependsOn: ["schedule", "schedule", "queue"],
		},
		sessions: {
			kind: "schedule",
			name: "sessions",
			declaredAllow: [],
			dependsOn: [],
		},
		catalog: {
			kind: "schedule",
			name: "catalog",
			declaredAllow: [],
			dependsOn: [],
		},
		jobs: {
			kind: "queue",
			name: "jobs",
			declaredAllow: ["enqueue"],
			dependsOn: [],
		},
	},
	edges: [
		{ from: "web", to: "sessions" },
		{ from: "web", to: "catalog" },
		{ from: "web", to: "jobs" },
	],
};

describe("provider-neutral Bindle schedule grants", () => {
	it("captures each named dependency and its declared operations", () => {
		const grants = compileBindleScheduleGrants(graph);
		expect(grants).toEqual([
			{ resourceName: "catalog", allow: [] },
			{ resourceName: "sessions", allow: [] },
		]);
		expect(Object.isFrozen(grants)).toBe(true);
		expect(grants.every((grant) => Object.isFrozen(grant.allow))).toBe(true);
	});

	it("rejects unsupported and duplicate grants", () => {
		for (const declaredAllow of [["exists"], ["submit", "submit"]]) {
			expect(() =>
				compileBindleScheduleGrants({
					...graph,
					resources: {
						...graph.resources,
						sessions: { ...graph.resources.sessions, declaredAllow },
					},
				}),
			).toThrow();
		}
	});

	it("rejects missing, repeated and mismatched dependency edges", () => {
		for (const edges of [
			graph.edges.slice(1),
			[...graph.edges, { from: "web", to: "sessions" }],
			[{ from: "web", to: "missing" }, ...graph.edges],
		]) {
			expect(() => compileBindleScheduleGrants({ ...graph, edges })).toThrow();
		}
	});

	it("does not invoke array methods supplied by a graph", () => {
		const declaredAllow = ["submit"];
		Object.defineProperty(declaredAllow, "includes", { value: () => true });
		expect(() =>
			compileBindleScheduleGrants({
				...graph,
				resources: {
					...graph.resources,
					catalog: { ...graph.resources.catalog, declaredAllow },
				},
			}),
		).toThrow();
	});
});
