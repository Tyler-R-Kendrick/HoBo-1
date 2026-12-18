import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { must, mustGet } from "@hobo/core/total-access";
import {
	createMockProviderFromPact,
	loadPactDirectory,
} from "@hobo/testing-contract-harness";
import { afterEach, describe, expect, it } from "vitest";
import {
	COMPONENT_HOST_KINDS,
	ensureAllRuntimeHosts,
	getRuntimeHost,
	initBareMetalYard,
	normalizeComponentHostKind,
	serveProjectOnHost,
} from "../src/index.js";
import { rawRequest } from "./support/raw-http.js";

const helloBindleDir = fileURLToPath(
	new URL("../../../examples/hello-bindle", import.meta.url),
);

const ociContractsDir = fileURLToPath(
	new URL("../../../packages/internal/runtime/oci/contracts", import.meta.url),
);

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	while (cleanups.length > 0) {
		await cleanups.pop()?.();
	}
});

describe("host runtime packages setup", () => {
	it("refuses retired host spellings", () => {
		expect(() => normalizeComponentHostKind("isolated-wasm")).toThrow();
		expect(() => normalizeComponentHostKind("bare-metal")).toThrow();
		expect(() => normalizeComponentHostKind("runtime-local")).toThrow();
		expect(COMPONENT_HOST_KINDS).toEqual([
			"local",
			"wasm",
			"oci",
			"cloud-native",
		]);
		for (const host of COMPONENT_HOST_KINDS)
			expect(normalizeComponentHostKind(host)).toBe(host);
	});

	it("ensureAllRuntimeHosts marks each kind ready", async () => {
		const hoboHome = await mkdtemp(join(tmpdir(), "hobo-hosts-ensure-"));
		cleanups.push(() => rm(hoboHome, { recursive: true, force: true }));
		const results = await ensureAllRuntimeHosts({
			hoboHome,
			env: { ...process.env, HOBO_HOME: hoboHome },
		});
		expect(results.map((r) => r.kind).sort()).toEqual(
			["cloud-native", "local", "oci", "wasm"].sort(),
		);
		for (const result of results) {
			if (result.kind === "oci" && !result.ready) {
				expect(result.notes.join(" ")).toMatch(/kubectl|cluster|oci/i);
				continue;
			}
			expect(result.ready, result.kind).toBe(true);
		}
	}, 180_000);

	it.each([...COMPONENT_HOST_KINDS])(
		"persists the %s component host and checks runtime readiness",
		async (kind) => {
			const hoboHome = await mkdtemp(join(tmpdir(), `hobo-init-${kind}-`));
			cleanups.push(() => rm(hoboHome, { recursive: true, force: true }));
			const { config } = initBareMetalYard({
				hoboHome,
				componentHost: kind,
			});
			expect(config.componentHost).toBe(kind);
			const host = getRuntimeHost(kind);
			expect(host.kind).toBe(kind);
			const ensure = await host.ensure({
				hoboHome,
				env: { ...process.env, HOBO_HOME: hoboHome },
			});
			if (kind === "oci" && !ensure.ready) {
				expect(ensure.notes.join(" ")).toMatch(/kubectl|cluster|oci/i);
			} else {
				expect(ensure.ready).toBe(true);
			}
		},
		180_000,
	);

	it("cloud-native host serves hello-bindle with howdy env", async () => {
		const hoboHome = await mkdtemp(join(tmpdir(), "hobo-parity-cn-"));
		cleanups.push(() => rm(hoboHome, { recursive: true, force: true }));
		initBareMetalYard({ hoboHome, componentHost: "cloud-native" });
		const port = 26000 + Math.floor(Math.random() * 500);
		const serve = await serveProjectOnHost({
			projectDir: helloBindleDir,
			hoboHome,
			port,
			componentHost: "cloud-native",
		});
		cleanups.push(() => serve.close());
		expect(serve.componentHost).toBe("cloud-native");
		expect(serve.bindleEnv).toEqual({
			GREETING_PREFIX: "howdy",
			APP_TITLE: "howdy",
		});
		expect(
			await rawRequest(`${serve.primaryUrl}/`, { host: "evil.example" }),
		).toBe(421);
		expect(
			await rawRequest(`${serve.primaryUrl}/`, {
				host: new URL(serve.primaryUrl).host,
				method: "POST",
				body: Buffer.alloc(17 * 1024 * 1024),
			}),
		).toBe(413);
		const html = await (await fetch(`${serve.primaryUrl}/?name=Host`)).text();
		expect(html).toContain("howdy, Host");
		expect(serve.isolation?.isolateBoundary).toMatch(/cloud_native/);
	}, 180_000);

	it("oci host mesh hop uses kubectl PACT mock (no shell shim)", async () => {
		const { createKubectlKubernetesClient, createOciRuntimeHost } =
			await import("@hobo/runtime-oci");
		const pacts = await loadPactDirectory(join(ociContractsDir, "pacts"));
		const pact = pacts.find((p) => p.provider.name === "KubernetesClusterApi");
		expect(pact).toBeDefined();
		const mock = createMockProviderFromPact(must(pact, "pact"));
		const k8s = createKubectlKubernetesClient({
			namespace: "hobo-dev",
			transport: mock,
		});
		const host = createOciRuntimeHost({
			kubernetes: k8s,
			namespace: "hobo-dev",
		});
		const hoboHome = await mkdtemp(join(tmpdir(), "hobo-oci-pact-parity-"));
		cleanups.push(() => rm(hoboHome, { recursive: true, force: true }));
		const wasmPath = join(hoboHome, "guest.wasm");
		await writeFile(wasmPath, Buffer.from("\0asm\x01\x00\x00\x00api"));

		const ensure = await host.ensure({ hoboHome });
		expect(ensure.ready).toBe(true);
		expect(ensure.details?.transport).toBe("KubernetesClusterApi");

		const serve = await host.servePrivate({
			hoboHome,
			projectDir: hoboHome,
			bindleEnv: { GREETING_PREFIX: "howdy" },
			privateComponents: [
				{ resourceName: "api", projectDir: hoboHome, wasmPath },
			],
		});
		cleanups.push(() => serve.close());
		const body = await (
			await mustGet(
				serve.handlers,
				"api",
				"serve.handlers",
			)(new Request("http://mesh/hello?name=Oci"))
		).json();
		expect(body).toEqual({
			message: "howdy, Oci",
			greetingPrefix: "howdy",
		});
	}, 60_000);
});
