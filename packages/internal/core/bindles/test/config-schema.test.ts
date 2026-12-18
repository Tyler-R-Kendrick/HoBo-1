import { describe, expect, it } from "vitest";

import {
	config,
	env,
	evaluateSecretlessConfigGate,
	fromBinding,
	generateCtxConfigSource,
	materializeAgentConfigView,
	schemaOnlyView,
	secret,
	sourceRankIndex,
} from "../src/index.js";

describe("secretless-first config schema (ADR-0027)", () => {
	it("builds typed schema with ranked sources", () => {
		const schema = config({
			LOG_LEVEL: env.string().default("info").enum(["debug", "info", "warn"]),
			FEATURE_X: env.boolean().default(false),
			MAX_CONCURRENCY: env.int().min(1).max(1000).default(32),
			DB_URL: secret.string().required().source("bound-resource"),
			API_KEY: secret.string().source("provider-federation"),
			STATIC_PASSWORD: secret
				.string()
				.source("static-escape")
				.ttl("7d")
				.rotation("required"),
		});
		expect(schema.kind).toBe("config-schema");
		expect(schema.schemaHash.startsWith("sha256:")).toBe(true);
		expect(schema.fields.DB_URL?.source).toBe("bound-resource");
		expect(schema.fields.STATIC_PASSWORD?.ttl).toBe("7d");
		expect(schema.fields.LOG_LEVEL?.sensitivity).toBe("public");
	});

	it("rejects static-escape TTL > 7d", () => {
		expect(() =>
			config({
				X: secret.string().source("static-escape").ttl("30d"),
			}),
		).toThrow(/7d/);
	});

	it("rejects sensitive defaults", () => {
		expect(() =>
			config({
				X: secret.string().default("super-secret"),
			}),
		).toThrow(/cannot have default values/);
	});

	it("schemaOnlyView never includes defaults for secrets", () => {
		const schema = config({
			LOG_LEVEL: env.string().default("info"),
			DB_URL: secret.string().required(),
		});
		const view = schemaOnlyView(schema);
		expect(view.fields.DB_URL?.sensitivity).toBe("sensitive");
		expect(JSON.stringify(view)).not.toMatch(/super-secret|password/i);
	});

	it("fromBinding marks bound-resource sensitive", () => {
		const field = fromBinding("db");
		expect(field.source).toBe("bound-resource");
		expect(field.sensitivity).toBe("sensitive");
	});

	it("publishes only public config values to agents", () => {
		const schema = config({
			PUBLIC_ZONE: env.string(),
			HOST_ZONE: env.string().sensitivity("internal"),
			ACCESS: secret.string(),
		});
		const view = materializeAgentConfigView(schema, {
			PUBLIC_ZONE: "west",
			get HOST_ZONE() {
				throw new Error("host-only value read");
			},
			get ACCESS() {
				throw new Error("broker-only value read");
			},
		});
		expect(view).toEqual({
			PUBLIC_ZONE: "west",
			HOST_ZONE: "[REDACTED:camp-value:HOST_ZONE]",
			ACCESS: "[REDACTED:bound-resource:ACCESS]",
		});
		expect(() =>
			config({
				HOST_ZONE: env.string().sensitivity("internal").default("private"),
			}),
		).toThrow(/cannot have default values/);
		const field = secret.string();
		expect(() => field.sensitivity("public")).toThrow(/require sensitive/);
		expect(config({ ACCESS: field }).fields.ACCESS?.sensitivity).toBe(
			"sensitive",
		);
	});

	it("reads agent config values by own property and keeps inherited names as data", () => {
		const schema = config({
			constructor: env.string().default("fallback"),
			toString: env.string(),
			["__proto__"]: env.string(),
		});
		const view = materializeAgentConfigView(
			schema,
			JSON.parse('{"__proto__":"kept","toString":"own"}'),
		);
		expect(Object.entries(view)).toEqual([
			["constructor", "fallback"],
			["toString", "own"],
			["__proto__", "kept"],
		]);
	});

	it.each([
		{},
		{ sensitive: true },
		{ sensitivity: "private" },
		{ sensitivity: "public", sensitive: true },
		{ sensitivity: "sensitive", sensitive: false },
	])(
		"rejects malformed classifications before reading any config value",
		(classification) => {
			const schema = structuredClone(
				config({ FIRST: env.string(), LAST: env.string() }),
			);
			const field = schema.fields.LAST;
			expect(field).toBeDefined();
			if (!field) throw new Error("fixture field missing");
			Reflect.deleteProperty(field, "sensitivity");
			Object.assign(field, classification);
			const values = {
				get FIRST(): string {
					throw new Error("value read");
				},
			};
			expect(() => config(schema.fields)).toThrow(/classification/);
			expect(() => materializeAgentConfigView(schema, values)).toThrow(
				/classification/,
			);
			expect(() => schemaOnlyView(schema)).toThrow(/classification/);
			expect(() => generateCtxConfigSource(schema)).toThrow(/classification/);
			expect(evaluateSecretlessConfigGate({ schema })).toMatchObject({
				ok: false,
				reasons: [{ code: "schema-malformed" }],
			});
		},
	);

	it("source ranking order", () => {
		expect(sourceRankIndex("bound-resource")).toBeLessThan(
			sourceRankIndex("static-escape"),
		);
	});

	it("env() annotation still works for resource injection", () => {
		const ann = env({ GREETING: "hi" });
		expect(ann.option).toBe("env");
		expect(ann.config.GREETING).toBe("hi");
	});

	it("generates typed ctx.config source without secret values", () => {
		const schema = config({
			LOG_LEVEL: env.string().default("info").enum(["debug", "info"]),
			DB_URL: secret.string().required().source("bound-resource"),
		});
		const src = generateCtxConfigSource(schema);
		expect(src).toContain("export interface CtxConfig");
		expect(src).toContain("LOG_LEVEL");
		expect(src).toContain("DB_URL");
		expect(src).toMatch(/REDACTED/);
		expect(src).not.toMatch(/password|super-secret/i);
	});

	it("quotes ctx.config property names that are not identifiers", () => {
		const injected =
			"a: number; }\nexport const pwned = 1;\ninterface Z {\n  b";
		const schema = config({
			"database-url": env.string(),
			plain_name: env.string(),
			[injected]: env.string(),
		});
		const src = generateCtxConfigSource(schema);
		expect(src).toContain('  readonly "database-url"?: string;');
		expect(src).toContain("  readonly plain_name?: string;");
		expect(src).toContain(`  readonly ${JSON.stringify(injected)}?: string;`);
		expect(src).not.toMatch(/^export const pwned/m);
	});

	it("refuses a ctx.config interface name that is not an identifier", () => {
		const schema = config({ LOG_LEVEL: env.string() });
		expect(() =>
			generateCtxConfigSource(schema, {
				interfaceName: "X {}\nexport const pwned = 1;\ninterface Y",
			}),
		).toThrow(/interface name/);
	});

	it("can-deploy dimension forbids static-escape in production", () => {
		const schema = config({
			STATIC_AUTH: secret
				.string()
				.source("static-escape")
				.ttl("7d")
				.rotation("required"),
		});
		const gate = evaluateSecretlessConfigGate({
			schema,
			environment: "production",
		});
		expect(gate.ok).toBe(false);
		expect(gate.reasons.some((r) => r.code === "static-escape-forbidden")).toBe(
			true,
		);
		const dev = evaluateSecretlessConfigGate({
			schema,
			environment: "dev",
			forbidStaticEscape: false,
		});
		expect(dev.ok).toBe(true);
	});
});
