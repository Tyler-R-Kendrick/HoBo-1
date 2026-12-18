import { describe, expect, it } from "vitest";

import {
	assertNoPlaintextConformance,
	createCampSecretsPort,
	createContractAssertedConfigFixtures,
	createLocalStationSecretsPort,
	createMemorySecretsPort,
	resolveConfigSchema,
} from "../src/index.js";

describe("residual secrets isolation", () => {
	it("local station residual defaults to memory", () => {
		const port = createLocalStationSecretsPort({ stationId: "iso" });
		expect(port.kind).toBe("memory-fixture");
	});

	it("requires an imported backend before dispatching", () => {
		const env = { HOBO_LOCAL_SECRETS_BACKEND: "team-secrets" };
		expect(() => createLocalStationSecretsPort({ env })).toThrow(
			/unregistered/,
		);
		const port = { ...createMemorySecretsPort(), kind: "team-secrets" };
		const station = createLocalStationSecretsPort({
			env,
			providers: new Map([[port.kind, () => port]]),
		});
		expect(station).toBe(port);
		expect(() => createCampSecretsPort({ backend: port.kind })).toThrow(
			/unregistered/,
		);
		expect(
			createCampSecretsPort({
				backend: port.kind,
				providers: new Map([[port.kind, () => port]]),
			}),
		).toBe(port);
	});

	it("resolves previously configured fixture backends through imported factories", async () => {
		const schema = {
			kind: "config-schema",
			schemaVersion: "hobo.config-schema/v1",
			schemaHash: "sha256:fixture",
			fields: {},
		} as const;
		const options = { residualBackend: "team-secrets", stationId: "test" };
		await expect(
			createContractAssertedConfigFixtures(schema, options),
		).rejects.toThrow(/unregistered/);
		const imported = { ...createMemorySecretsPort(), kind: "team-secrets" };
		const fixture = await createContractAssertedConfigFixtures(schema, {
			...options,
			providers: new Map([[imported.kind, () => imported]]),
		});
		expect(fixture.secretsPort).toBe(imported);
		expect(
			createLocalStationSecretsPort({
				env: { HOBO_LOCAL_SECRETS_BACKEND: "MEMORY" },
			}).kind,
		).toBe("memory-fixture");
	});
	it("keeps config field names that match Object.prototype members as data", async () => {
		const fixture = await createContractAssertedConfigFixtures(
			{
				kind: "config-schema",
				schemaVersion: "hobo.config-schema/v1",
				schemaHash: "sha256:prototype-names",
				fields: {
					constructor: {
						kind: "config-field",
						type: "string",
						required: false,
						sensitivity: "public",
						source: "camp-value",
						defaultValue: "camp-default",
					},
					["__proto__"]: {
						kind: "config-field",
						type: "string",
						required: true,
						sensitivity: "sensitive",
						source: "bound-resource",
					},
				},
			},
			{ stationId: "prototype-names" },
		);
		expect(Object.hasOwn(fixture.campValues, "constructor")).toBe(true);
		expect(fixture.campValues.constructor).toBe("camp-default");
		expect(Object.hasOwn(fixture.boundTokens, "__proto__")).toBe(true);
		expect(Object.getPrototypeOf(fixture.boundTokens)).toBeNull();
	});
	it("agent/events never receive residual material", async () => {
		const port = createMemorySecretsPort();
		await port.put("SERVICE_TOKEN", "residual-material-should-not-leak");
		const schema = {
			kind: "config-schema" as const,
			schemaVersion: "hobo.config-schema/v1" as const,
			schemaHash: "sha256:iso" as const,
			fields: {
				SERVICE_TOKEN: {
					kind: "config-field" as const,
					name: "SERVICE_TOKEN",
					type: "string" as const,
					required: true,
					sensitivity: "sensitive" as const,
					source: "provider-federation" as const,
				},
			},
		};
		const resolved = await resolveConfigSchema({
			tenant: "iso",
			schema,
			secretsPort: port,
			forbidStaticEscape: true,
		});
		expect(resolved.agentView.SERVICE_TOKEN).toMatch(/REDACTED/);
		const blob = JSON.stringify({
			agentView: resolved.agentView,
			events: resolved.events,
			entries: resolved.entries,
		});
		expect(blob).not.toContain("residual-material-should-not-leak");
		const conf = assertNoPlaintextConformance({
			agentContext: resolved.agentView,
			events: resolved.events,
		});
		expect(conf.ok).toBe(true);
	});
});
