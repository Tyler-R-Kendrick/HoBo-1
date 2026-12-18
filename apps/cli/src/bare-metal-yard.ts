import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { YardRuntime } from "@hobo/commands";
import { ensureHoboHome } from "@hobo/core/hobo-home";
import type { BindleDefinition } from "@hobo-labs/sdk";
import { camp } from "@hobo-labs/sdk/primitives/camps";
import { type Yard, yard } from "@hobo-labs/sdk/primitives/yards";
import { bindleScope, descriptorFromHandle } from "@hobo-labs/sdk/topology";
import { createDefaultYardRuntime } from "./compose.js";
import { defaultHoboHome } from "./hobo-home.js";
import {
	isJsonNumber,
	isJsonObject,
	isJsonString,
	type JsonObject,
	type JsonValue,
	parseJsonValue,
} from "./json.js";
import { BARE_METAL_PROVIDER_ID } from "./local-provider.js";

// public-contract: yard document schema id persisted under HOBO_HOME.
export const BARE_METAL_YARD_SCHEMA = "hobo.yard/v1" as const;
// public-contract: yard kind discriminator for the bare-metal lane.
export const BARE_METAL_YARD_KIND = "bare-metal" as const;
// public-contract: default yard name when none is supplied.
export const DEFAULT_BARE_METAL_YARD_NAME = "local";
export const DEFAULT_DEV_PORT = 4000;

export const COMPONENT_HOST_KINDS = [
	"local",
	"wasm",
	"oci",
	"cloud-native",
] as const;
export type ComponentHostKind = (typeof COMPONENT_HOST_KINDS)[number];
export const DEFAULT_COMPONENT_HOST: ComponentHostKind = "local";
export function normalizeComponentHostKind(
	raw: JsonValue | undefined,
): ComponentHostKind {
	const host = COMPONENT_HOST_KINDS.find((kind) => kind === raw);
	if (host === undefined)
		throw new TypeError(
			`yard config componentHost must be one of ${COMPONENT_HOST_KINDS.join("|")} (got ${String(raw)})`,
		);
	return host;
}

export function assertComponentHostField(
	options: JsonObject | { readonly componentHost?: ComponentHostKind },
): void {
	if ("host" in options)
		throw new TypeError(
			"unexpected host field; select the Camp runtime with componentHost",
		);
}

export interface BareMetalYardConfig {
	readonly schemaVersion: typeof BARE_METAL_YARD_SCHEMA;
	readonly kind: typeof BARE_METAL_YARD_KIND;
	readonly name: string;
	readonly dataDir: string;
	readonly providerId: typeof BARE_METAL_PROVIDER_ID;
	readonly defaultPort: number;
	readonly componentHost: ComponentHostKind;
}

export interface BareMetalYard {
	readonly config: BareMetalYardConfig;
	readonly runtime: YardRuntime;
	readonly close: () => void;
}

export { defaultHoboHome } from "./hobo-home.js";

export function yardConfigPath(hoboHome: string): string {
	return join(hoboHome, "yard.json");
}

export function defaultYardDataDir(hoboHome: string, name: string): string {
	return join(hoboHome, "yards", name);
}

export function parseBareMetalYardConfig(
	input: JsonValue | undefined,
): BareMetalYardConfig {
	if (!isJsonObject(input)) {
		throw new TypeError("yard config must be an object");
	}
	const raw = input;
	if (raw.schemaVersion !== BARE_METAL_YARD_SCHEMA) {
		throw new TypeError(
			`yard config schemaVersion must be ${BARE_METAL_YARD_SCHEMA}`,
		);
	}
	if (raw.kind !== BARE_METAL_YARD_KIND) {
		throw new TypeError(`yard config kind must be ${BARE_METAL_YARD_KIND}`);
	}
	if (!isJsonString(raw.name) || raw.name.length === 0) {
		throw new TypeError("yard config name must be a non-empty string");
	}
	if (!isJsonString(raw.dataDir) || raw.dataDir.length === 0) {
		throw new TypeError("yard config dataDir must be a non-empty string");
	}
	if (raw.providerId !== BARE_METAL_PROVIDER_ID) {
		throw new TypeError(
			`yard config providerId must be ${BARE_METAL_PROVIDER_ID}`,
		);
	}
	const defaultPort =
		isJsonNumber(raw.defaultPort) && Number.isInteger(raw.defaultPort)
			? raw.defaultPort
			: DEFAULT_DEV_PORT;
	assertComponentHostField(raw);
	const componentHost = normalizeComponentHostKind(raw.componentHost);
	return {
		schemaVersion: BARE_METAL_YARD_SCHEMA,
		kind: BARE_METAL_YARD_KIND,
		name: raw.name,
		dataDir: raw.dataDir,
		providerId: BARE_METAL_PROVIDER_ID,
		defaultPort,
		componentHost,
	};
}

export function scaffoldBareMetalYardConfig(
	options: {
		readonly hoboHome?: string;
		readonly name?: string;
		readonly dataDir?: string;
		readonly defaultPort?: number;
		readonly componentHost?: ComponentHostKind;
	} = {},
): BareMetalYardConfig {
	const hoboHome = options.hoboHome ?? defaultHoboHome();
	const name = options.name ?? DEFAULT_BARE_METAL_YARD_NAME;
	assertComponentHostField(options);
	const componentHost = normalizeComponentHostKind(
		options.componentHost === undefined
			? DEFAULT_COMPONENT_HOST
			: options.componentHost,
	);
	return {
		schemaVersion: BARE_METAL_YARD_SCHEMA,
		kind: BARE_METAL_YARD_KIND,
		name,
		dataDir: options.dataDir ?? defaultYardDataDir(hoboHome, name),
		providerId: BARE_METAL_PROVIDER_ID,
		defaultPort: options.defaultPort ?? DEFAULT_DEV_PORT,
		componentHost,
	};
}

export function initBareMetalYard(
	options: {
		readonly hoboHome?: string;
		readonly name?: string;
		readonly dataDir?: string;
		readonly defaultPort?: number;
		readonly componentHost?: ComponentHostKind;
		readonly force?: boolean;
	} = {},
) {
	const hoboHome = options.hoboHome ?? defaultHoboHome();
	const configPath = yardConfigPath(hoboHome);
	if (existsSync(configPath) && options.force !== true) {
		throw new Error(
			`local Yard already configured at ${configPath}. Run \`hobo doctor\` to inspect local hosting.`,
		);
	}
	const config = scaffoldBareMetalYardConfig(options);
	ensureHoboHome(hoboHome);
	mkdirSync(config.dataDir, { recursive: true });
	writeFileSync(configPath, `${JSON.stringify(config, null, "\t")}\n`, "utf8");
	return { config, configPath };
}

export function loadBareMetalYardConfig(
	hoboHome: string = defaultHoboHome(),
): BareMetalYardConfig | null {
	const configPath = yardConfigPath(hoboHome);
	if (!existsSync(configPath)) {
		return null;
	}
	const text = readFileSync(configPath, "utf8");
	JSON.parse(text);
	return parseBareMetalYardConfig(parseJsonValue(text));
}

export function openBareMetalYard(
	options: { readonly hoboHome?: string; readonly autoInit?: boolean } = {},
): BareMetalYard {
	const hoboHome = options.hoboHome ?? defaultHoboHome();
	let config = loadBareMetalYardConfig(hoboHome);
	if (config === null) {
		if (options.autoInit === false) {
			throw new Error(
				`no local Yard at ${yardConfigPath(hoboHome)}; run \`hobo up\``,
			);
		}
		config = initBareMetalYard({ hoboHome }).config;
	}
	mkdirSync(config.dataDir, { recursive: true });
	const runtime = createDefaultYardRuntime({ dataDir: config.dataDir });
	return {
		config,
		runtime,
		close: () => {
			const store = runtime.store as { close?: () => void };
			store.close?.();
		},
	};
}

export function composeBareMetalTopology(
	definition: BindleDefinition,
	options: {
		readonly yardName?: string;
		readonly campEnv?: string;
		readonly dataDir: string;
	},
): Yard {
	void bindleScope(definition.name, (collector) => {
		for (const resource of Object.values(definition.resources)) {
			const port =
				resource.kind === "api" ||
				resource.kind === "web" ||
				resource.kind === "service"
					? "wasi:http"
					: resource.kind === "kv"
						? "hobo:key-value"
						: resource.kind === "bucket"
							? "hobo:object-store"
							: "hobo:data";
			collector.use(
				descriptorFromHandle({
					kind: resource.kind,
					name: resource.name,
					port,
				}),
			);
		}
	});

	const homeCamp = camp(options.campEnv ?? "dev", {
		envType: "development",
		require: ["managed-http-runtime"],
		runtimeRequirements: ["local"],
		labels: { bindle: definition.name },
	});

	return yard(options.yardName ?? "bare-metal", {
		provider: BARE_METAL_PROVIDER_ID,
		regions: ["local"],
		componentHosts: ["local", "wasm", "oci"],
		camps: [homeCamp],
		properties: {
			dataDir: options.dataDir,
		},
	});
}
