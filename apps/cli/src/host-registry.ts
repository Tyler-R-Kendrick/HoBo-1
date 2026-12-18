import { createCloudflareCloudNativeProvider } from "@hobo/cloud-cloudflare/cloud-native";
import {
	createCloudNativeRuntimeHost,
	createMockCloudNativeProvider,
} from "@hobo/runtime-cloud-native";
import type {
	FetchHandler,
	HoboRuntimeHost,
	HoboRuntimeHostKind,
	PrivateComponentSpec,
	PrivateServeResult,
	RuntimeEnsureResult,
} from "@hobo-labs/core";
import { createLocalRuntimeHost } from "@hobo-labs/platform-sdk/runtimes/local";
import { createOciRuntimeHost } from "@hobo-labs/platform-sdk/runtimes/oci";
import {
	createWasmRuntimeHost,
	ensureIsolatedWasmToolchain,
	preparePrivateWasmComponent,
} from "@hobo-labs/platform-sdk/runtimes/wasm";

import type { ComponentHostKind } from "./bare-metal-yard.js";
import { normalizeComponentHostKind } from "./bare-metal-yard.js";

export function toRuntimeHostKind(
	kind: ComponentHostKind,
): HoboRuntimeHostKind {
	return kind;
}

export function getRuntimeHost(kind: ComponentHostKind): HoboRuntimeHost {
	const normalized = normalizeComponentHostKind(kind);
	switch (normalized) {
		case "local":
			return createLocalRuntimeHost();
		case "wasm":
			return createWasmRuntimeHost();
		case "oci":
			return createOciRuntimeHost();
		case "cloud-native":
			return createCloudNativeRuntimeHost({
				providers: [
					createMockCloudNativeProvider(),
					createCloudflareCloudNativeProvider({
						accountId: process.env.CLOUDFLARE_ACCOUNT_ID,
					}),
				],
				defaultProvider: "mock",
			});
		default: {
			const _exhaustive: never = normalized;
			throw new Error(`unknown component host: ${String(_exhaustive)}`);
		}
	}
}

export async function ensureAllRuntimeHosts(options: {
	readonly hoboHome: string;
	readonly env?: NodeJS.ProcessEnv;
	readonly emitProgress?: (message: string) => void;
	readonly kinds?: readonly ComponentHostKind[];
}): Promise<readonly RuntimeEnsureResult[]> {
	const kinds =
		options.kinds ?? (["local", "wasm", "oci", "cloud-native"] as const);
	const results: RuntimeEnsureResult[] = [];
	for (const kind of kinds) {
		const host = getRuntimeHost(kind);
		results.push(
			await host.ensure({
				hoboHome: options.hoboHome,
				...(options.env !== undefined ? { env: options.env } : undefined),
				...(options.emitProgress !== undefined
					? { emitProgress: options.emitProgress }
					: undefined),
			}),
		);
	}
	return results;
}

export async function buildPrivateComponentSpecs(options: {
	readonly kind: ComponentHostKind;
	readonly projectDir: string;
	readonly hoboHome: string;
	readonly privateEntries: readonly {
		readonly name: string;
		readonly handler: FetchHandler;
		readonly modulePath?: string;
	}[];
	readonly emitProgress?: (message: string) => void;
}): Promise<PrivateComponentSpec[]> {
	const kind = normalizeComponentHostKind(options.kind);
	const emit = options.emitProgress ?? (() => {});

	if (kind === "local" || kind === "cloud-native") {
		return options.privateEntries.map((entry) => ({
			resourceName: entry.name,
			projectDir: options.projectDir,
			handler: entry.handler,
			...(entry.modulePath !== undefined
				? { modulePath: entry.modulePath }
				: undefined),
		}));
	}

	await ensureIsolatedWasmToolchain({
		hoboHome: options.hoboHome,
		emitProgress: emit,
	});
	const specs: PrivateComponentSpec[] = [];
	for (const entry of options.privateEntries) {
		const prepared = await preparePrivateWasmComponent({
			projectDir: options.projectDir,
			resourceName: entry.name,
			hoboHome: options.hoboHome,
			...(entry.modulePath !== undefined
				? { modulePath: entry.modulePath }
				: undefined),
			emitProgress: emit,
		});
		if (kind === "wasm") {
			specs.push({
				resourceName: entry.name,
				projectDir: options.projectDir,
				wasmPath: prepared.wasmPath,
				...(entry.modulePath !== undefined
					? { modulePath: entry.modulePath }
					: undefined),
			});
		} else {
			specs.push({
				resourceName: entry.name,
				projectDir: options.projectDir,
				wasmPath: prepared.wasmPath,
				...(entry.modulePath !== undefined
					? { modulePath: entry.modulePath }
					: undefined),
			});
		}
	}
	return specs;
}

export async function servePrivateOnHost(options: {
	readonly kind: ComponentHostKind;
	readonly projectDir: string;
	readonly hoboHome: string;
	readonly privateEntries: readonly {
		readonly name: string;
		readonly handler: FetchHandler;
		readonly modulePath?: string;
	}[];
	readonly bindleEnv?: Readonly<Record<string, string>>;
	readonly emitProgress?: (message: string) => void;
}): Promise<PrivateServeResult> {
	const kind = normalizeComponentHostKind(options.kind);
	const host = getRuntimeHost(kind);
	const privateComponents = await buildPrivateComponentSpecs({
		kind,
		projectDir: options.projectDir,
		hoboHome: options.hoboHome,
		privateEntries: options.privateEntries,
		...(options.emitProgress !== undefined
			? { emitProgress: options.emitProgress }
			: undefined),
	});
	return host.servePrivate({
		hoboHome: options.hoboHome,
		projectDir: options.projectDir,
		privateComponents,
		...(options.bindleEnv !== undefined
			? { bindleEnv: options.bindleEnv }
			: undefined),
		...(options.emitProgress !== undefined
			? { emitProgress: options.emitProgress }
			: undefined),
	});
}
