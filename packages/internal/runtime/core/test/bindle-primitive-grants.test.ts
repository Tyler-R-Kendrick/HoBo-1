import { describe, expect, it } from "vitest";
import { compileBindleBucketGrants } from "../src/bindle-bucket-grants.js";
import { compileBindleJobGrants } from "../src/bindle-job-grants.js";
import { compileBindleKvGrants } from "../src/bindle-kv-grants.js";
import { compileBindleFlagGrants } from "../src/bindle-resource-grants.js";
import { compileBindleScheduleGrants } from "../src/bindle-schedule-grants.js";

interface GrantResource {
	readonly kind: string;
	readonly name: string;
	readonly declaredAllow: readonly string[];
	readonly dependsOn: readonly string[];
}

const cases = [
	{
		name: "bucket",
		compile: compileBindleBucketGrants,
		first: { name: "images", allow: ["read", "write"] },
		second: { name: "archive", allow: ["read"] },
		extra: { name: "settings", kind: "kv", allow: ["get"] },
		expected: [
			{ resourceName: "archive", allow: ["read"] },
			{ resourceName: "images", allow: ["read", "write"] },
		],
		invalidAllow: [[], ["read", "read"], ["get"], ["read", "presign"]],
		error: "bindle_bucket.invalid_binding",
		tamper: { target: "archive", verb: "read" },
	},
	{
		name: "job",
		compile: compileBindleJobGrants,
		first: { name: "sessions", allow: ["submit"] },
		second: { name: "catalog", allow: ["submit"] },
		extra: { name: "jobs", kind: "queue", allow: ["enqueue"] },
		expected: [
			{ resourceName: "catalog", allow: ["submit"] },
			{ resourceName: "sessions", allow: ["submit"] },
		],
		invalidAllow: [["exists"], ["submit", "submit"], []],
		tamper: { target: "catalog", verb: "submit" },
	},
	{
		name: "kv",
		compile: compileBindleKvGrants,
		first: { name: "sessions", allow: ["get", "set", "delete"] },
		second: { name: "catalog", allow: ["get"] },
		extra: { name: "jobs", kind: "queue", allow: ["enqueue"] },
		expected: [
			{ resourceName: "catalog", allow: ["get"] },
			{ resourceName: "sessions", allow: ["get", "set", "delete"] },
		],
		invalidAllow: [["exists"], ["get", "get"], []],
		tamper: { target: "catalog", verb: "get" },
	},
	{
		name: "schedule",
		compile: compileBindleScheduleGrants,
		first: { name: "sessions", allow: [] },
		second: { name: "catalog", allow: [] },
		extra: { name: "jobs", kind: "queue", allow: ["enqueue"] },
		expected: [
			{ resourceName: "catalog", allow: [] },
			{ resourceName: "sessions", allow: [] },
		],
		invalidAllow: [["exists"], ["submit", "submit"]],
		tamper: { target: "catalog", verb: "submit" },
	},
	{
		name: "flag",
		compile: compileBindleFlagGrants,
		first: { name: "checkout", allow: ["eval"] },
		second: { name: "release", allow: ["eval", "change"] },
		expected: [
			{ resourceName: "checkout", allow: ["eval"] },
			{ resourceName: "release", allow: ["eval", "change"] },
		],
		invalidAllow: [["read"], ["eval", "eval"], []],
		error: "bindle_flag.invalid_binding",
	},
] as const;

describe.each(cases)("provider-neutral Bindle $name grants", (c) => {
	const resources = new Map<string, GrantResource>([
		[
			"web",
			{
				kind: "web",
				name: "web",
				declaredAllow: [],
				dependsOn: c.extra ? [c.name, c.name, c.extra.kind] : [c.name, c.name],
			},
		],
		[
			c.first.name,
			{
				kind: c.name,
				name: c.first.name,
				declaredAllow: c.first.allow,
				dependsOn: [],
			},
		],
		[
			c.second.name,
			{
				kind: c.name,
				name: c.second.name,
				declaredAllow: c.second.allow,
				dependsOn: [],
			},
		],
	]);
	if (c.extra) {
		resources.set(c.extra.name, {
			kind: c.extra.kind,
			name: c.extra.name,
			declaredAllow: c.extra.allow,
			dependsOn: [],
		});
	}
	const edges = [
		{ from: "web", to: c.first.name },
		{ from: "web", to: c.second.name },
	];
	if (c.extra) edges.push({ from: "web", to: c.extra.name });
	const baseResources = Object.fromEntries(resources);
	const graph = {
		bindleName: "shop",
		applicationName: "web",
		resources: baseResources,
		edges,
	};

	it("captures each named dependency and only its declared operations", () => {
		const grants = c.compile(graph);
		expect(grants).toEqual(c.expected);
		expect(Object.isFrozen(grants)).toBe(true);
		expect(grants.every((grant) => Object.isFrozen(grant.allow))).toBe(true);
	});

	it("rejects invalid grants", () => {
		for (const declaredAllow of c.invalidAllow) {
			const call = () =>
				c.compile({
					...graph,
					resources: {
						...graph.resources,
						[c.first.name]: {
							kind: c.name,
							name: c.first.name,
							declaredAllow,
							dependsOn: [],
						},
					},
				});
			if ("error" in c && c.error) expect(call).toThrow(c.error);
			else expect(call).toThrow();
		}
	});

	it("rejects missing, repeated and mismatched dependency edges", () => {
		for (const nextEdges of [
			edges.slice(1),
			[...edges, { from: "web", to: c.first.name }],
			[{ from: "web", to: "missing" }, ...edges],
		]) {
			const call = () => c.compile({ ...graph, edges: nextEdges });
			if ("error" in c && c.error) expect(call).toThrow(c.error);
			else expect(call).toThrow();
		}
	});

	if ("tamper" in c && c.tamper) {
		it("does not invoke caller-provided array helpers", () => {
			const declaredAllow = [c.tamper.verb];
			Object.defineProperty(declaredAllow, "includes", { value: () => true });
			const call = () =>
				c.compile({
					...graph,
					resources: {
						...graph.resources,
						[c.tamper.target]: {
							kind: c.name,
							name: c.tamper.target,
							declaredAllow,
							dependsOn: [],
						},
					},
				});
			if ("error" in c && c.error) expect(call).toThrow(c.error);
			else expect(call).toThrow();
		});
	}
});
