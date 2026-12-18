import { describe, expect, it } from "vitest";
import { compileBindleFlagGrants } from "../src/bindle-resource-grants.js";

const graph = {
	bindleName: "shop",
	applicationName: "web",
	resources: {
		web: {
			kind: "web",
			name: "web",
			declaredAllow: [],
			dependsOn: ["flag", "flag"],
		},
		checkout: {
			kind: "flag",
			name: "checkout",
			declaredAllow: ["eval"],
			dependsOn: [],
		},
		release: {
			kind: "flag",
			name: "release",
			declaredAllow: ["eval", "change"],
			dependsOn: [],
		},
	},
	edges: [
		{ from: "web", to: "checkout" },
		{ from: "web", to: "release" },
	],
};

describe("provider-neutral Bindle flag grants", () => {
	it("captures the declared operations for each named flag", () => {
		const grants = compileBindleFlagGrants(graph);
		expect(grants).toEqual([
			{ resourceName: "checkout", allow: ["eval"] },
			{ resourceName: "release", allow: ["eval", "change"] },
		]);
		expect(Object.isFrozen(grants)).toBe(true);
		expect(grants.every((grant) => Object.isFrozen(grant.allow))).toBe(true);
	});

	it("rejects unsupported, duplicate and empty operations", () => {
		for (const declaredAllow of [["read"], ["eval", "eval"], []]) {
			expect(() =>
				compileBindleFlagGrants({
					...graph,
					resources: {
						...graph.resources,
						checkout: { ...graph.resources.checkout, declaredAllow },
					},
				}),
			).toThrow("bindle_flag.invalid_binding");
		}
	});

	it("rejects missing, repeated and mismatched dependency edges", () => {
		for (const edges of [
			graph.edges.slice(1),
			[...graph.edges, { from: "web", to: "checkout" }],
			[{ from: "web", to: "missing" }, ...graph.edges],
		])
			expect(() => compileBindleFlagGrants({ ...graph, edges })).toThrow(
				"bindle_flag.invalid_binding",
			);
	});
});
