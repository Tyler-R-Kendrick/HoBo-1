import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { first } from "@hobo/core/total-access";
import { LOCAL_HOST_PROVIDER_ID } from "@hobo/economics-broker";
import { afterEach, describe, expect, it } from "vitest";
import {
	createYardBrokerCatalog,
	defaultComponentHostFromBroker,
	defaultEmbeddedPolicySet,
	describeBrokerRuntime,
	EMBEDDED_BROKER_SCHEMA,
	type EmbeddedBrokerState,
	loadEmbeddedBrokerState,
	saveEmbeddedBrokerState,
} from "../src/broker-runtime.js";
import { RUNTIME_PROVIDER_IDS } from "../src/runtime-catalog.js";

const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

function home(): string {
	const dir = mkdtempSync(join(tmpdir(), "hobo-broker-runtime-"));
	dirs.push(dir);
	return dir;
}

function state(
	overrides: Partial<EmbeddedBrokerState> = {},
): EmbeddedBrokerState {
	return {
		schemaVersion: EMBEDDED_BROKER_SCHEMA,
		brokerId: "broker:local/test",
		preferredComponentHost: "local",
		catalogHash: "sha256:test",
		updatedAt: "2026-01-01T00:00:00.000Z",
		...overrides,
	};
}

function providers(catalog: ReturnType<typeof createYardBrokerCatalog>) {
	return new Set(catalog.definitions().map((d) => d.providerId));
}

describe("createYardBrokerCatalog", () => {
	it("always offers the local process yard for both ports and a wildcard", () => {
		const catalog = createYardBrokerCatalog({ includeWasmSandbox: false });
		const ports = catalog
			.definitions()
			.filter((d) => d.providerId === LOCAL_HOST_PROVIDER_ID)
			.map((d) => d.port);
		expect(ports).toEqual(
			expect.arrayContaining(["hobo:http-service", "hobo:web-app", "*"]),
		);
	});

	it("offers no wasm or oci entries when neither is installed", () => {
		const catalog = createYardBrokerCatalog({ includeWasmSandbox: false });
		expect(providers(catalog)).toEqual(new Set([LOCAL_HOST_PROVIDER_ID]));
	});

	it("adds the Wasm component host when wasm is installed", () => {
		const catalog = createYardBrokerCatalog({ includeWasmSandbox: true });
		expect(providers(catalog).has(RUNTIME_PROVIDER_IDS.wasm)).toBe(true);
		const componentHosts = catalog
			.definitions()
			.filter((d) => d.features.includes("component-host"));
		expect(componentHosts.length).toBeGreaterThan(0);
	});

	it("adds the oci entries only when oci is installed", () => {
		expect(
			providers(
				createYardBrokerCatalog({
					includeWasmSandbox: false,
					includeOci: true,
				}),
			).has(RUNTIME_PROVIDER_IDS.oci),
		).toBe(true);
		expect(
			providers(
				createYardBrokerCatalog({
					includeWasmSandbox: false,
					includeOci: false,
				}),
			).has(RUNTIME_PROVIDER_IDS.oci),
		).toBe(false);
	});

	it("records zero service fees for local process and wasm", () => {
		const catalog = createYardBrokerCatalog({
			includeWasmSandbox: true,
			includeOci: true,
		});
		const priceOf = (providerId: string) =>
			Number(
				catalog.definitions().find((d) => d.providerId === providerId)?.cost
					.marginalPrice,
			);
		expect(priceOf(RUNTIME_PROVIDER_IDS.wasm)).toBe(0);
		expect(priceOf(LOCAL_HOST_PROVIDER_ID)).toBe(0);
		expect(priceOf(RUNTIME_PROVIDER_IDS.oci)).toBeGreaterThan(0);
		for (const definition of catalog.definitions()) {
			expect(definition.cost.pricingStatus).toBe(
				definition.providerId === RUNTIME_PROVIDER_IDS.oci
					? "estimate"
					: "verified-zero",
			);
		}
	});

	it("matches a definition to its own port and refuses another", () => {
		const definition = createYardBrokerCatalog({ includeWasmSandbox: false })
			.definitions()
			.find((d) => d.port === "hobo:http-service");
		expect(definition?.satisfies({ port: "hobo:http-service" })).toEqual({
			kind: "full",
		});
		expect(definition?.satisfies({ port: "hobo:web-app" })).toEqual({
			kind: "none",
		});
	});

	it("lets a wildcard definition satisfy any port", () => {
		const wildcard = createYardBrokerCatalog({ includeWasmSandbox: false })
			.definitions()
			.find((d) => d.port === "*");
		expect(wildcard?.satisfies({ port: "anything:at-all" })).toEqual({
			kind: "full",
		});
	});

	it("gives each installed combination a distinct catalog hash", () => {
		const hashes = new Set(
			[
				{ includeWasmSandbox: false },
				{ includeWasmSandbox: true },
				{ includeWasmSandbox: false, includeOci: true },
				{ includeWasmSandbox: true, includeOci: true },
			].map((options) => createYardBrokerCatalog(options).catalogHash),
		);
		expect(hashes.size).toBe(4);
	});

	it("hands out copies so a caller cannot mutate the catalog", () => {
		const catalog = createYardBrokerCatalog({ includeWasmSandbox: true });
		first(catalog.definitions(), "catalog definitions").providerId = "tampered";
		expect(catalog.definitions().some((d) => d.providerId === "tampered")).toBe(
			false,
		);
	});
});

describe("defaultEmbeddedPolicySet", () => {
	it("denies the wasm sandbox exactly when it is not preferred", () => {
		expect(
			defaultEmbeddedPolicySet("b", { preferWasmSandbox: false })
				.placementPolicies[0]?.deniedProviders,
		).toEqual([RUNTIME_PROVIDER_IDS.wasm]);
		expect(
			defaultEmbeddedPolicySet("b", { preferWasmSandbox: true })
				.placementPolicies[0]?.deniedProviders,
		).toEqual([]);
	});

	it("permits an offered wasm runtime by default", () => {
		expect(
			defaultEmbeddedPolicySet("b").placementPolicies[0]?.deniedProviders,
		).toEqual([]);
	});

	it("leaves the allow-list empty so every catalog provider is eligible", () => {
		const policy = defaultEmbeddedPolicySet("b").placementPolicies[0];
		expect(policy?.allowedProviders).toEqual([]);
		expect(policy?.allowedRegions).toEqual([]);
		expect(policy?.requireExplicitCamps).toBe(false);
	});

	it("carries the broker id it was built for", () => {
		expect(defaultEmbeddedPolicySet("broker:local/host").brokerId).toBe(
			"broker:local/host",
		);
	});

	it("keeps the embedded delivery on the in-process conductor and non-pruning", () => {
		const policies = defaultEmbeddedPolicySet("b");
		expect(policies.delivery.reconcilerMode).toBe("conductor");
		expect(policies.delivery.prune).toBe(false);
		expect(policies.requiredConnectorKinds).toEqual([]);
	});

	it("starts billing at zero spend with a non-zero quota", () => {
		const billing = defaultEmbeddedPolicySet("b").billing;
		expect(billing.quotaUsed).toBe(0);
		expect(billing.budgetUsd).toBe(0);
		expect(billing.quotaLimit).toBeGreaterThan(0);
	});
});

describe("persisted broker state", () => {
	it("reports no state when nothing has been written", () => {
		expect(loadEmbeddedBrokerState(home())).toBeNull();
	});

	it("round-trips a saved state and creates the home directory", () => {
		const dir = join(home(), "nested");
		const path = saveEmbeddedBrokerState(state(), dir);
		expect(readFileSync(path, "utf8").endsWith("\n")).toBe(true);
		expect(loadEmbeddedBrokerState(dir)?.brokerId).toBe("broker:local/test");
	});

	it("rejects an unsupported broker document", () => {
		const dir = home();
		const saved = saveEmbeddedBrokerState(state(), dir);
		writeFileSync(
			saved,
			JSON.stringify({ ...state(), schemaVersion: "unknown" }),
		);
		expect(() => loadEmbeddedBrokerState(dir)).toThrow();
	});

	it("rejects a truncated broker document", () => {
		const dir = home();
		const saved = saveEmbeddedBrokerState(state(), dir);
		writeFileSync(saved, "{");
		expect(() => loadEmbeddedBrokerState(dir)).toThrow();
	});
});

describe("describeBrokerRuntime", () => {
	it("names both files it looked at, whether or not they exist", () => {
		const described = describeBrokerRuntime(home());
		expect(described.yardConfigPath).toContain("yard");
		expect(described.brokerStatePath).toContain("broker-runtime.json");
		expect(described.yard).toBeNull();
		expect(described.broker).toBeNull();
	});

	it("returns the parsed broker state once one has been written", () => {
		const dir = home();
		saveEmbeddedBrokerState(state({ brokerId: "broker:local/described" }), dir);
		expect(describeBrokerRuntime(dir).broker?.brokerId).toBe(
			"broker:local/described",
		);
	});
});

describe("defaultComponentHostFromBroker", () => {
	it("uses the remembered preference when there is one", () => {
		const dir = home();
		saveEmbeddedBrokerState(state({ preferredComponentHost: "wasm" }), dir);
		expect(defaultComponentHostFromBroker(dir)).toBe("wasm");
	});

	it.each(["isolated-wasm", "frobnicate", null])(
		"refuses invalid saved host %s",
		(preferredComponentHost) => {
			const dir = home();
			const saved = saveEmbeddedBrokerState(state(), dir);
			writeFileSync(
				saved,
				JSON.stringify({ ...state(), preferredComponentHost }),
			);
			expect(() => defaultComponentHostFromBroker(dir)).toThrow(
				/componentHost/,
			);
		},
	);

	it("falls back to the default host when no state exists at all", () => {
		expect(["local", "wasm", "oci", "cloud-native"]).toContain(
			defaultComponentHostFromBroker(home()),
		);
	});
});
