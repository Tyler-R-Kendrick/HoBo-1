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

export const WASM_SANDBOX_PROVIDER_ID = "@hobo/provider-wasm-sandbox" as const;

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
	if (id === "runtime-local") return "local";
	if (id === "runtime-wasm") return "wasm";
	if (id === "runtime-oci") return "oci";
	if (id === "runtime-cloud-native") return "cloud-native";
	return undefined;
}

export function hostToRuntimeInstallId(
	host: ComponentHostKind,
): RuntimeInstallId {
	if (host === "local") return "runtime-local";
	if (host === "wasm") return "runtime-wasm";
	if (host === "oci") return "runtime-oci";
	if (host === "cloud-native") return "runtime-cloud-native";
	throw new TypeError(`unknown component host: ${String(host)}`);
}

const RUNTIME_PORTS = [
	"hobo:runtime-host",
	"hobo:http-service",
	"hobo:web-app",
	"wasi:http",
	"*",
] as const;

export function createLocalRuntimeCatalogEntry(): RegistrableProvider {
	return createProviderFromPorts(RUNTIME_PROVIDER_IDS.local, [
		"hobo:runtime-host",
		"hobo:http-service",
		"hobo:web-app",
		"wasi:http",
	]);
}

export function createWasmRuntimeCatalogEntry(): RegistrableProvider {
	return createProviderFromPorts(RUNTIME_PROVIDER_IDS.wasm, [...RUNTIME_PORTS]);
}

export function createOciRuntimeCatalogEntry(): RegistrableProvider {
	return createProviderFromPorts(RUNTIME_PROVIDER_IDS.oci, [...RUNTIME_PORTS]);
}

export function createCloudNativeRuntimeCatalogEntry(): RegistrableProvider {
	return createProviderFromPorts(RUNTIME_PROVIDER_IDS["cloud-native"], [
		"hobo:runtime-host",
		"*",
	]);
}

export function createRuntimeInstallableFactory(
	id: RuntimeInstallId,
): () => RegistrableProvider {
	if (id === "runtime-local") return createLocalRuntimeCatalogEntry;
	if (id === "runtime-wasm") return createWasmRuntimeCatalogEntry;
	if (id === "runtime-oci") return createOciRuntimeCatalogEntry;
	if (id === "runtime-cloud-native")
		return createCloudNativeRuntimeCatalogEntry;
	throw new TypeError(`unknown runtime install id: ${String(id)}`);
}

export function providerIdToHost(
	providerId: string,
): ComponentHostKind | undefined {
	return COMPONENT_HOST_KINDS.find(
		(kind) => RUNTIME_PROVIDER_IDS[kind] === providerId,
	);
}
