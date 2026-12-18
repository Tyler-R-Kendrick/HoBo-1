import type { RegistrableProvider } from "@hobo/control-plane";

import {
	COMPONENT_HOST_KINDS,
	type ComponentHostKind,
} from "./bare-metal-yard.js";
import { createProviderFromPorts } from "./local-provider.js";

export const RUNTIME_PROVIDER_IDS = {
	local: "@hobo/runtime-local",
	wasm: "@hobo/runtime-wasm",
	oci: "@hobo/runtime-oci",
	"cloud-native": "@hobo/runtime-cloud-native",
} as const;

// public-contract: WASM sandbox provider package id for runtime installs.
export const WASM_SANDBOX_PROVIDER_ID = "@hobo/provider-wasm-sandbox" as const;
// public-contract: OCI runtime provider package id for runtime installs.
export const OCI_PROVIDER_ID = "@hobo/provider-oci" as const;

export const RUNTIME_INSTALL_IDS = [
	"runtime-local",
	"runtime-wasm",
	"runtime-oci",
	"runtime-cloud-native",
] as const;

export type RuntimeInstallId = (typeof RUNTIME_INSTALL_IDS)[number];

export function runtimeInstallIdToHost(
	id: string,
): ComponentHostKind | undefined {
	return COMPONENT_HOST_KINDS.find((host) => `runtime-${host}` === id);
}

export function hostToRuntimeInstallId(
	host: ComponentHostKind,
): RuntimeInstallId {
	if (!COMPONENT_HOST_KINDS.includes(host))
		throw new TypeError(`unknown component host: ${String(host)}`);
	return `runtime-${host}`;
}

const SANDBOXED_RUNTIME_PORTS = [
	"hobo:runtime-host",
	"hobo:http-service",
	"hobo:web-app",
	"wasi:http",
	"*",
] as const;

const RUNTIME_PORTS = {
	local: [
		"hobo:runtime-host",
		"hobo:http-service",
		"hobo:web-app",
		"wasi:http",
	],
	wasm: SANDBOXED_RUNTIME_PORTS,
	oci: SANDBOXED_RUNTIME_PORTS,
	"cloud-native": ["hobo:runtime-host", "*"],
} as const satisfies Record<ComponentHostKind, readonly string[]>;

export function createRuntimeCatalogEntry(
	host: ComponentHostKind,
): RegistrableProvider {
	return createProviderFromPorts(
		RUNTIME_PROVIDER_IDS[host],
		RUNTIME_PORTS[host],
	);
}

export function createLocalRuntimeCatalogEntry(): RegistrableProvider {
	return createRuntimeCatalogEntry("local");
}

export function createWasmRuntimeCatalogEntry(): RegistrableProvider {
	return createRuntimeCatalogEntry("wasm");
}

export function createOciRuntimeCatalogEntry(): RegistrableProvider {
	return createRuntimeCatalogEntry("oci");
}

export function createCloudNativeRuntimeCatalogEntry(): RegistrableProvider {
	return createRuntimeCatalogEntry("cloud-native");
}

export function createRuntimeInstallableFactory(
	id: RuntimeInstallId,
): () => RegistrableProvider {
	const host = runtimeInstallIdToHost(id);
	if (host === undefined)
		throw new TypeError(`unknown runtime install id: ${String(id)}`);
	return () => createRuntimeCatalogEntry(host);
}

export function providerIdToHost(
	providerId: string,
): ComponentHostKind | undefined {
	return COMPONENT_HOST_KINDS.find(
		(kind) => RUNTIME_PROVIDER_IDS[kind] === providerId,
	);
}
