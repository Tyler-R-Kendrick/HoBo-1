import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { first, must } from "@hobo/core/total-access";
import {
	ensureIsolatedWasmToolchain,
	PINNED_WASMTIME_VERSION,
	resolvePrivateWasmGuest,
} from "@hobo/runtime-wasm";
import { afterEach, describe, expect, it } from "vitest";
import {
	HOBO_ENV_HEADER_PREFIX,
	INTERNAL_ROUTER_HOST,
	initBareMetalYard,
	probeWasmHostInstall,
	serveBindleOnLocalYard,
	serveProjectOnHost,
} from "../src/index.js";
import { rawRequest } from "./support/raw-http.js";

const helloBindleDir = fileURLToPath(
	new URL("../../../examples/hello-bindle", import.meta.url),
);

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
	while (cleanups.length > 0) {
		await cleanups.pop()?.();
	}
});

describe("Yard / Camp / component host + hobo-managed sandboxes", () => {
	it("probes the four component hosts on the local Yard", () => {
		const probe = probeWasmHostInstall();
		expect(probe.engineKind).toBe("wasmtime");
		expect(probe.componentHosts.local).toContain("Camp capability");
		expect(probe.componentHosts.wasm).toContain("wasmtime OS-process");
		expect(probe.componentHosts.oci).toContain("Kubernetes");
		expect(probe.componentHosts["cloud-native"]).toContain(
			"explicitly registered providers",
		);
	});

	it("probes for wasmtime under HOBO_HOME/tools, where ensure installs it", async () => {
		const hoboHome = await mkdtemp(join(tmpdir(), "hobo-probe-"));
		cleanups.push(() => rm(hoboHome, { recursive: true, force: true }));
		const env = { HOBO_HOME: hoboHome, HOME: join(hoboHome, "user") };
		const bin = join(hoboHome, "tools", "wasmtime");
		await mkdir(join(hoboHome, "tools"));
		await writeFile(bin, "#!/bin/sh\necho 'wasmtime 99.0.0 (stand-in)'\n", {
			mode: 0o755,
		});
		const found = probeWasmHostInstall({ env });
		expect(found.wasmtimeCliAvailable).toBe(true);
		expect(found.notes[0]).toContain(`at ${bin}`);
	});

	it("local component host: Yard places Camp; only web is public", async () => {
		const hoboHome = await mkdtemp(join(tmpdir(), "hobo-local-"));
		cleanups.push(() => rm(hoboHome, { recursive: true, force: true }));
		initBareMetalYard({ hoboHome, componentHost: "local" });
		const port = 23000 + Math.floor(Math.random() * 500);
		const serve = await serveBindleOnLocalYard({
			projectDir: helloBindleDir,
			hoboHome,
			port,
		});
		cleanups.push(() => serve.close());

		expect(serve.componentHost).toBe("local");
		expect(serve.yard.kind).toBe("yard");
		expect(serve.campId).toContain("dev");
		expect(serve.exposedEndpoints).toHaveLength(1);
		expect(serve.exposedEndpoints[0]?.resourceName).toBe("web");
		const api = serve.endpoints.find((e) => e.resourceName === "api");
		expect(api?.port).toBeNull();
		expect(api?.url).toBe(`http://hello-bindle.${INTERNAL_ROUTER_HOST}/api`);

		const authority = new URL(serve.primaryUrl).host;
		expect(
			await rawRequest(`${serve.primaryUrl}/`, { host: "evil.example" }),
		).toBe(421);
		expect(
			await rawRequest(`${serve.primaryUrl}/`, {
				host: `rebound.example:${new URL(serve.primaryUrl).port}`,
			}),
		).toBe(421);
		expect(
			await rawRequest(`${serve.primaryUrl}/`, {
				host: authority,
				method: "POST",
				body: Buffer.alloc(17 * 1024 * 1024),
			}),
		).toBe(413);
		const html = await (await fetch(`${serve.primaryUrl}/?name=Local`)).text();
		expect(html).toContain("howdy, Local");
		expect(html).toContain("howdy");
		expect(serve.bindleEnv).toEqual({
			GREETING_PREFIX: "howdy",
			APP_TITLE: "howdy",
		});
	});

	it("wasm host via hobo path: private api in wasmtime sandbox (defaults)", async () => {
		const hoboHome = await mkdtemp(join(tmpdir(), "hobo-iso-"));
		cleanups.push(() => rm(hoboHome, { recursive: true, force: true }));

		await ensureIsolatedWasmToolchain({ hoboHome });
		initBareMetalYard({ hoboHome, componentHost: "wasm" });

		const port = 24000 + Math.floor(Math.random() * 500);
		const serve = await serveProjectOnHost({
			componentHost: "wasm",
			projectDir: helloBindleDir,
			hoboHome,
			port,
		});
		cleanups.push(() => serve.close());

		expect(serve.componentHost).toBe("wasm");
		const isolation = must(serve.isolation, "wasm host isolation");
		expect(isolation.isolateBoundary).toBe("wasmtime_process");
		expect(isolation.privateSandboxes).toBe(1);
		expect(isolation.wasmtimeVersion).toMatch(/^\d+\.\d+\.\d+$/);
		expect(isolation.wasmPaths?.length).toBe(1);
		expect(
			existsSync(
				first(
					must(isolation.wasmPaths, "isolation.wasmPaths"),
					"isolation.wasmPaths",
				),
			),
		).toBe(true);
		expect(serve.exposedEndpoints).toHaveLength(1);
		expect(serve.bindleEnv).toEqual({
			GREETING_PREFIX: "howdy",
			APP_TITLE: "howdy",
		});
		expect(HOBO_ENV_HEADER_PREFIX).toBe("x-hobo-env-");

		const html = await (await fetch(`${serve.primaryUrl}/?name=Iso`)).text();
		expect(html).toContain("howdy, Iso");
	}, 180_000);

	it("pins wasmtime floor for sandboxes", () => {
		expect(PINNED_WASMTIME_VERSION).toBe("46.0.1");
	});

	it("resolves private wasm from src/<resourceName>.ts by resource name", () => {
		const resolved = resolvePrivateWasmGuest({
			projectDir: helloBindleDir,
			resourceName: "api",
		});
		expect(resolved.appModulePath).toMatch(/src[/\\]api\.ts$/);
		expect(resolved.guestSourcePath).toBeNull();
		expect(resolved.wasmPath).toBeNull();
	});
});
