import { parseManifest } from "@hobo/bindles";
import { describe, expect, it } from "vitest";
import { lowerManifest } from "../src/index.js";

const manifestOf = (
	resources: Parameters<typeof parseManifest>[0]["resources"],
) =>
	parseManifest({
		schema: "hobo.manifest/v1",
		componentHost: { kind: "wasmtime", version: "1.0.0" },
		resources,
	});

describe("SDK resource lowering", () => {
	it.each([
		[
			"key-value",
			{
				cache: { type: "data.v1", port: "hobo:data", paradigm: "key-value" },
				database: {
					type: "data.v1",
					port: "hobo:data",
					paradigm: "relational",
				},
				explicit: { type: "data.v1", port: "hobo:kv" },
			},
			[
				{ name: "cache", port: "kv", require: [] },
				{ name: "database", port: "database", require: [] },
				{ name: "explicit", port: "kv", require: ["eventual"] },
			],
		],
		[
			"object",
			{
				bucket: { type: "data.v1", port: "hobo:data", paradigm: "object" },
				database: {
					type: "data.v1",
					port: "hobo:data",
					paradigm: "relational",
				},
				explicit: { type: "data.v1", port: "hobo:kv", paradigm: "object" },
			},
			[
				{ name: "bucket", port: "objectStore", require: ["durable"] },
				{ name: "database", port: "database", require: [] },
				{ name: "explicit", port: "kv", require: ["eventual"] },
			],
		],
		[
			"queue",
			{
				jobs: { type: "data.v1", port: "hobo:data", paradigm: "queue" },
				explicit: { type: "data.v1", port: "hobo:kv", paradigm: "queue" },
			},
			[
				{ name: "explicit", port: "kv", require: ["eventual"] },
				{ name: "jobs", port: "queue", require: [] },
			],
		],
		[
			"topic",
			{
				events: { type: "data.v1", port: "hobo:data", paradigm: "topic" },
				jobs: { type: "data.v1", port: "hobo:data", paradigm: "queue" },
			},
			[
				{ name: "events", port: "topic", require: [] },
				{ name: "jobs", port: "queue", require: [] },
			],
		],
		[
			"secret",
			{
				config: {
					type: "data.v1",
					port: "hobo:data",
					paradigm: "secret",
					allow: ["put", "access", "put"],
				},
			},
			[{ name: "config", port: "secretRef", require: ["access", "put"] }],
		],
	])(
		"lowers %s resources while preserving explicit ports",
		(_name, resources, expected) => {
			expect(lowerManifest(manifestOf(resources))).toMatchObject(expected);
		},
	);

	it("rejects an unsupported secret operation and preserves explicit secret port overrides", () => {
		const secret = {
			type: "data.v1",
			port: "hobo:data",
			paradigm: "secret",
			allow: ["put", "access", "put"],
		};
		expect(() =>
			lowerManifest(manifestOf({ config: { ...secret, allow: ["invented"] } })),
		).toThrow(/unsupported access operation/u);
		expect(
			lowerManifest(manifestOf({ config: { ...secret, port: "hobo:kv" } })),
		).toMatchObject([{ name: "config", port: "kv", require: ["eventual"] }]);
	});
});
