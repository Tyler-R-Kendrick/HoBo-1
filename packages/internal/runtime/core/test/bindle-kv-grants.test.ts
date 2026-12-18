import { describe, expect, it } from "vitest";
import { compileBindleKvGrants } from "../src/bindle-kv-grants.js";

const graph = {
	bindleName: "shop",
	applicationName: "web",
	resources: {
		web: {
			kind: "web",
			name: "web",
			declaredAllow: [],
			dependsOn: ["kv", "kv", "queue"],
		},
		sessions: {
			kind: "kv",
			name: "sessions",
			declaredAllow: ["get", "set", "delete"],
			dependsOn: [],
		},
		catalog: {
			kind: "kv",
			name: "catalog",
			declaredAllow: ["get"],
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

describe("provider-neutral Bindle key-value grants", () => {
	it("captures each named dependency and its declared operations", () => {
		const grants = compileBindleKvGrants(graph);
		expect(grants).toEqual([
			{ resourceName: "catalog", allow: ["get"] },
			{ resourceName: "sessions", allow: ["get", "set", "delete"] },
		]);
		expect(Object.isFrozen(grants)).toBe(true);
		expect(grants.every((grant) => Object.isFrozen(grant.allow))).toBe(true);
	});

	it("rejects unsupported, duplicate and empty grants", () => {
		for (const declaredAllow of [["exists"], ["get", "get"], []]) {
			expect(() =>
				compileBindleKvGrants({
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
			expect(() => compileBindleKvGrants({ ...graph, edges })).toThrow();
		}
	});

	it("does not invoke array methods supplied by a graph", () => {
		const declaredAllow = ["get"];
		Object.defineProperty(declaredAllow, "includes", { value: () => true });
		expect(() =>
			compileBindleKvGrants({
				...graph,
				resources: {
					...graph.resources,
					catalog: { ...graph.resources.catalog, declaredAllow },
				},
			}),
		).toThrow();
	});
});
