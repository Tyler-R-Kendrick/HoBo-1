import { describe, expect, it } from "vitest";
import { compileBindleJobGrants } from "../src/bindle-job-grants.js";

const graph = {
	bindleName: "shop",
	applicationName: "web",
	resources: {
		web: {
			kind: "web",
			name: "web",
			declaredAllow: [],
			dependsOn: ["job", "job", "queue"],
		},
		sessions: {
			kind: "job",
			name: "sessions",
			declaredAllow: ["submit"],
			dependsOn: [],
		},
		catalog: {
			kind: "job",
			name: "catalog",
			declaredAllow: ["submit"],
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

describe("provider-neutral Bindle job grants", () => {
	it("captures each named dependency and its declared operations", () => {
		const grants = compileBindleJobGrants(graph);
		expect(grants).toEqual([
			{ resourceName: "catalog", allow: ["submit"] },
			{ resourceName: "sessions", allow: ["submit"] },
		]);
		expect(Object.isFrozen(grants)).toBe(true);
		expect(grants.every((grant) => Object.isFrozen(grant.allow))).toBe(true);
	});

	it("rejects unsupported, duplicate and empty grants", () => {
		for (const declaredAllow of [["exists"], ["submit", "submit"], []]) {
			expect(() =>
				compileBindleJobGrants({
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
			expect(() => compileBindleJobGrants({ ...graph, edges })).toThrow();
		}
	});

	it("does not invoke array methods supplied by a graph", () => {
		const declaredAllow = ["submit"];
		Object.defineProperty(declaredAllow, "includes", { value: () => true });
		expect(() =>
			compileBindleJobGrants({
				...graph,
				resources: {
					...graph.resources,
					catalog: { ...graph.resources.catalog, declaredAllow },
				},
			}),
		).toThrow();
	});
});
