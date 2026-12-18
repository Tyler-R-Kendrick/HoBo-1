import { describe, expect, it } from "vitest";
import { compileBindleBucketGrants } from "../src/bindle-bucket-grants.js";

const graph = {
	bindleName: "shop",
	applicationName: "web",
	resources: {
		web: {
			name: "web",
			kind: "web",
			declaredAllow: [],
			dependsOn: ["bucket", "bucket", "kv"],
		},
		images: {
			name: "images",
			kind: "bucket",
			declaredAllow: ["read", "write"],
			dependsOn: [],
		},
		archive: {
			name: "archive",
			kind: "bucket",
			declaredAllow: ["read"],
			dependsOn: [],
		},
		settings: {
			name: "settings",
			kind: "kv",
			declaredAllow: ["get"],
			dependsOn: [],
		},
	},
	edges: [
		{ from: "web", to: "images" },
		{ from: "web", to: "archive" },
		{ from: "web", to: "settings" },
	],
};

describe("provider-neutral Bindle bucket grants", () => {
	it("captures each named bucket and only its declared verbs", () => {
		const grants = compileBindleBucketGrants(graph);
		expect(grants).toEqual([
			{ resourceName: "archive", allow: ["read"] },
			{ resourceName: "images", allow: ["read", "write"] },
		]);
		expect(Object.isFrozen(grants)).toBe(true);
		expect(grants.every((grant) => Object.isFrozen(grant.allow))).toBe(true);
	});
	it("rejects grants that are empty, duplicated or use another primitive's verbs", () => {
		for (const declaredAllow of [
			[],
			["read", "read"],
			["get"],
			["read", "presign"],
		]) {
			expect(() =>
				compileBindleBucketGrants({
					...graph,
					resources: {
						...graph.resources,
						images: { ...graph.resources.images, declaredAllow },
					},
				}),
			).toThrow("bindle_bucket.invalid_binding");
		}
	});
	it("rejects absent, repeated, or substituted dependencies", () => {
		for (const edges of [
			graph.edges.slice(1),
			[...graph.edges, graph.edges[0]],
			[{ from: "web", to: "unknown" }, ...graph.edges],
		]) {
			expect(() => compileBindleBucketGrants({ ...graph, edges })).toThrow(
				"bindle_bucket.invalid_binding",
			);
		}
	});
	it("does not invoke caller-provided array helpers", () => {
		const declaredAllow = ["read"];
		Object.defineProperty(declaredAllow, "includes", { value: () => true });
		expect(() =>
			compileBindleBucketGrants({
				...graph,
				resources: {
					...graph.resources,
					archive: { ...graph.resources.archive, declaredAllow },
				},
			}),
		).toThrow("bindle_bucket.invalid_binding");
	});
});
