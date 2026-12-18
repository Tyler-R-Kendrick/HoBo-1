import { join } from "node:path";
import { HoboHomeUnavailable, resolveHoboHome } from "@hobo/core/hobo-home";
import { must } from "@hobo-labs/core/total-access";
import {
	createInProcessWasmtimeEngine,
	createWasmtimeCliEngine,
} from "@hobo-labs/platform-sdk/runtimes/local";
import { PINNED_WASMTIME_VERSION } from "@hobo-labs/platform-sdk/runtimes/wasm";
import type { BindleDefinition } from "@hobo-labs/sdk";
import type { BareMetalServeResult } from "./bare-metal-host.js";
import {
	assertComponentHostField,
	type BareMetalYard,
	type ComponentHostKind,
	normalizeComponentHostKind,
} from "./bare-metal-yard.js";
import { isJsonString, type JsonObject } from "./json.js";
import { serveLocalContainers } from "./local-containers.js";
import { serveBindleOnLocalYard } from "./local-yard-serve.js";
import { serveProjectOnHost } from "./multi-host-serve.js";

export interface WasmHostProbe {
	readonly engineKind: "wasmtime";
	readonly engineSource: "cli" | "in-process";
	readonly engineVersion: string;
	readonly wasmtimeCliAvailable: boolean;
	readonly notes: readonly string[];
	readonly componentHosts: {
		readonly local: string;
		readonly wasm: string;
		readonly oci: string;
		readonly "cloud-native": string;
	};
}

function hoboToolsDir(env: NodeJS.ProcessEnv): string | undefined {
	try {
		return join(resolveHoboHome(env), "tools");
	} catch (error) {
		if (error instanceof HoboHomeUnavailable) return undefined;
		throw error;
	}
}

export function probeWasmHostInstall(
	options: { readonly binPath?: string; readonly env?: NodeJS.ProcessEnv } = {},
): WasmHostProbe {
	const env = options.env ?? process.env;
	const toolsDir = hoboToolsDir(env);
	const candidates = [
		options.binPath,
		env.HOBO_WASMTIME_BIN,
		toolsDir === undefined ? undefined : join(toolsDir, "wasmtime"),
		"wasmtime",
	].filter((value): value is string => isJsonString(value) && value.length > 0);

	const notes: string[] = [];
	const componentHosts = {
		local: "process-local mesh + component host (Camp capability)" as const,
		wasm: "wasmtime OS-process sandboxes for private components" as const,
		oci: "WASM-on-OCI scheduled on Kubernetes" as const,
		"cloud-native":
			"cloud-native host registry with explicitly registered providers" as const,
	};

	let lastError = "wasmtime not found";
	for (const binPath of candidates) {
		try {
			const engine = createWasmtimeCliEngine({ binPath });
			notes.push(`wasmtime CLI ok (${engine.version}) at ${binPath}`);
			notes.push(
				"Yard places Camps; component host is a Camp capability (not the Yard itself)",
			);
			notes.push(
				`wasm host uses real .wasm + wasmtime serve (pinned ${PINNED_WASMTIME_VERSION})`,
			);
			notes.push(
				"oci host packs WASM as OCI and schedules on Kubernetes via kubectl",
			);
			return {
				engineKind: "wasmtime",
				engineSource: "cli",
				engineVersion: engine.version,
				wasmtimeCliAvailable: true,
				notes,
				componentHosts,
			};
		} catch (error) {
			lastError = error instanceof Error ? error.message : String(error);
		}
	}

	notes.push(`wasmtime CLI unavailable: ${lastError}`);
	notes.push(
		`wasm will auto-download wasmtime ${PINNED_WASMTIME_VERSION} into ${toolsDir ?? "$HOBO_HOME/tools"} on first serve`,
	);
	notes.push(
		"local component host still runs (in-process engine; no .wasm bytes)",
	);
	const engine = createInProcessWasmtimeEngine();
	return {
		engineKind: "wasmtime",
		engineSource: "in-process",
		engineVersion: engine.version,
		wasmtimeCliAvailable: false,
		notes,
		componentHosts,
	};
}

export async function serveProjectOnLocalYard(options: {
	readonly projectDir: string;
	readonly definition?: BindleDefinition;
	readonly yard?: BareMetalYard;
	readonly port?: number;
	readonly hoboHome?: string;
	readonly emitProgress?: (message: string) => void;
	readonly componentHost?: ComponentHostKind;
	readonly localContainers?: {
		readonly digest: string;
		readonly projectDir: string;
		readonly workloadDigest: string;
		readonly secrets: Record<string, string>;
	};
}): Promise<
	BareMetalServeResult & {
		readonly componentHost: string;
		readonly check?: () => Promise<boolean>;
		readonly isolation?: {
			readonly privateWorkers: number;
			readonly privateSandboxes?: number;
			readonly meshHost: string;
			readonly isolateBoundary: string;
			readonly wasmtimeVersion?: string;
			readonly wasmPaths?: readonly string[];
			readonly details?: JsonObject;
		};
	}
> {
	assertComponentHostField(options);
	const requestedHost =
		options.componentHost === undefined
			? undefined
			: normalizeComponentHostKind(options.componentHost);
	if (options.localContainers) {
		if (requestedHost !== "oci" || !options.hoboHome)
			throw new Error(
				"Local container placement requires an OCI host and a HoBo home",
			);
		try {
			return await serveLocalContainers({
				...options.localContainers,
				hoboHome: options.hoboHome,
				executionProjectDir: options.projectDir,
			});
		} catch {
			throw new Error(
				"Could not start the local containers. Run `hobo doctor` to check local hosting.",
			);
		}
	}
	const owned =
		options.yard === undefined
			? (await import("./bare-metal-yard.js")).openBareMetalYard({
					...(options.hoboHome !== undefined
						? { hoboHome: options.hoboHome }
						: undefined),
				})
			: null;
	const yard = options.yard ?? must(owned);
	const componentHost = requestedHost ?? yard.config.componentHost;

	const wrapClose = <T extends { close: () => Promise<void> }>(
		result: T,
	): T => {
		if (owned === null) return result;
		const inner = result.close.bind(result);
		return {
			...result,
			close: async () => {
				await inner();
				owned.close();
			},
		};
	};

	if (componentHost === "local") {
		const result = await serveBindleOnLocalYard({
			...options,
			yard,
		});
		return wrapClose({ ...result, componentHost: "local" });
	}

	const result = await serveProjectOnHost({
		...options,
		yard,
		componentHost,
	});
	return wrapClose(result);
}
