import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { RegistrableProvider } from "@hobo/control-plane";
import {
	CLOUD_PROVIDER_EXTENSION_POINT,
	type HoboPluginManifest,
	type PluginExtensionDeclaration,
	PluginManifestParseError,
	type PluginPackageManifest,
	parsePluginPackageJson,
} from "@hobo-labs/core";
import { registerInstallable } from "./add-command.js";
import {
	isJsonObject,
	isJsonString,
	type JsonObject,
	type JsonValue,
} from "./json.js";

export class PluginLoadError extends Error {
	readonly code: string;
	constructor(code: string, message: string) {
		super(message);
		this.name = "PluginLoadError";
		this.code = code;
	}
}

export interface LoadedPluginExtension {
	readonly point: string;
	readonly export: string;
	readonly id?: string;
	readonly status: "registered" | "skipped";
	readonly reason?: string;
}

export interface LoadedPluginReport {
	readonly packageName: string;
	readonly extensions: ReadonlyArray<LoadedPluginExtension>;
}

export interface PluginHostHooks {
	registerInstallable?: (
		id: string,
		factory: () => RegistrableProvider,
		options?: { defaultHold?: boolean },
	) => void;
}

type ProviderFactory = () => RegistrableProvider;
type ProviderCandidate = JsonValue | RegistrableProvider;

function invalidProvider(
	packageName: string,
	declaration: PluginExtensionDeclaration,
): never {
	throw new PluginLoadError(
		"HOBO_PLUGIN_PROVIDER_SHAPE",
		`${packageName}: export "${declaration.export}" did not produce a CloudProvider (need id, regions[], capabilities[], capabilityManifest())`,
	);
}

function parseRegistrableProvider(
	packageName: string,
	declaration: PluginExtensionDeclaration,
	value: ProviderCandidate,
): RegistrableProvider {
	if (
		!isJsonObject(value) ||
		!isJsonString(value.id) ||
		value.id.length === 0
	) {
		return invalidProvider(packageName, declaration);
	}
	if (!Array.isArray(value.regions)) {
		return invalidProvider(packageName, declaration);
	}
	const regions: string[] = [];
	for (const region of value.regions) {
		if (!isJsonString(region)) return invalidProvider(packageName, declaration);
		regions.push(region);
	}
	if (!Array.isArray(value.capabilities)) {
		return invalidProvider(packageName, declaration);
	}
	const capabilities: RegistrableProvider["capabilities"] = [];
	for (const capability of value.capabilities) {
		if (!isJsonObject(capability) || !isJsonString(capability.port)) {
			return invalidProvider(packageName, declaration);
		}
		const { estimateCost, satisfies } = capability;
		if (
			!(satisfies instanceof Function) ||
			!(estimateCost instanceof Function)
		) {
			return invalidProvider(packageName, declaration);
		}
		capabilities.push({
			port: capability.port,
			satisfies: (request) => satisfies.apply(capability, [request]),
			estimateCost: (request) => estimateCost.apply(capability, [request]),
		});
	}
	const { capabilityManifest } = value;
	if (!(capabilityManifest instanceof Function)) {
		return invalidProvider(packageName, declaration);
	}
	return {
		id: value.id,
		regions,
		capabilities,
		capabilityManifest: () => {
			const manifest = capabilityManifest.apply(value, []);
			if (
				!isJsonObject(manifest) ||
				!isJsonString(manifest.providerId) ||
				!isJsonObject(manifest.published) ||
				!isJsonObject(manifest.capabilities) ||
				!isJsonObject(manifest.cost)
			) {
				return invalidProvider(packageName, declaration);
			}
			const publishedEntries: [string, string][] = [];
			for (const [documentPath, document] of Object.entries(
				manifest.published,
			)) {
				if (!isJsonString(document)) {
					return invalidProvider(packageName, declaration);
				}
				publishedEntries.push([documentPath, document]);
			}
			const published = Object.fromEntries(publishedEntries);
			return {
				providerId: manifest.providerId,
				published,
				capabilities: manifest.capabilities,
				cost: manifest.cost,
			};
		},
	};
}

function providerFactoryFrom(
	packageName: string,
	declaration: PluginExtensionDeclaration,
	moduleExports: JsonObject,
) {
	const candidate = Object.hasOwn(moduleExports, declaration.export)
		? moduleExports[declaration.export]
		: undefined;
	if (!(candidate instanceof Function)) {
		throw new PluginLoadError(
			"HOBO_PLUGIN_EXPORT_MISSING",
			`${packageName}: declared export "${declaration.export}" for ${declaration.point} is not a function export of the plugin entry`,
		);
	}
	const factory: ProviderFactory = () =>
		parseRegistrableProvider(
			packageName,
			declaration,
			candidate.apply(undefined, []),
		);
	const probe = factory();
	return { id: declaration.id ?? probe.id, factory };
}

export function registerPluginExtensions(
	manifest: PluginPackageManifest,
	moduleExports: JsonObject,
	hooks: PluginHostHooks = {},
): LoadedPluginReport {
	const register = hooks.registerInstallable ?? registerInstallable;
	const extensions = manifest.plugin.extensions.map(
		(declaration): LoadedPluginExtension => {
			if (declaration.point === CLOUD_PROVIDER_EXTENSION_POINT) {
				const { id, factory } = providerFactoryFrom(
					manifest.packageName,
					declaration,
					moduleExports,
				);
				register(id, factory);
				return {
					point: declaration.point,
					export: declaration.export,
					id,
					status: "registered",
				};
			}
			return {
				point: declaration.point,
				export: declaration.export,
				...(declaration.id !== undefined ? { id: declaration.id } : undefined),
				status: "skipped",
				reason: `extension point ${declaration.point} has no host registration seam in this composition root`,
			};
		},
	);
	return { packageName: manifest.packageName, extensions };
}

export interface PluginModuleNamespace {
	readonly [exportName: string]:
		| JsonValue
		| ((...args: never[]) => RegistrableProvider);
}

export interface LoadPluginOptions extends PluginHostHooks {
	importModule?: (specifier: string) => Promise<PluginModuleNamespace>;
}

function resolvePluginPackage(specifier: string) {
	const require = createRequire(path.join(process.cwd(), "noop.js"));
	let packageJsonPath: string;
	if (
		specifier.startsWith(".") ||
		specifier.startsWith("/") ||
		specifier.startsWith("file:")
	) {
		const dir = specifier.startsWith("file:")
			? new URL(specifier).pathname
			: path.resolve(specifier);
		packageJsonPath = path.join(dir, "package.json");
	} else {
		try {
			packageJsonPath = require.resolve(`${specifier}/package.json`);
		} catch {
			const entry = require.resolve(specifier);
			let dir = path.dirname(entry);
			for (;;) {
				const candidate = path.join(dir, "package.json");
				try {
					const packageJson = JSON.parse(readFileSync(candidate, "utf8"));
					if (packageJson.name === specifier)
						return { packageDir: dir, packageJson };
				} catch {}
				const parent = path.dirname(dir);
				if (parent === dir) {
					throw new PluginLoadError(
						"HOBO_PLUGIN_PACKAGE_JSON",
						`cannot locate package.json for plugin specifier "${specifier}"`,
					);
				}
				dir = parent;
			}
		}
	}
	try {
		return {
			packageDir: path.dirname(packageJsonPath),
			packageJson: JSON.parse(readFileSync(packageJsonPath, "utf8")),
		};
	} catch (error) {
		throw new PluginLoadError(
			"HOBO_PLUGIN_PACKAGE_JSON",
			`cannot read package.json for plugin specifier "${specifier}": ${String(error)}`,
		);
	}
}

export async function loadHoboPlugin(
	specifier: string,
	options: LoadPluginOptions = {},
): Promise<LoadedPluginReport> {
	const { packageDir, packageJson } = resolvePluginPackage(specifier);
	const manifest = parsePluginPackageJson(packageJson);
	const entryPath = path.join(packageDir, manifest.plugin.entry);
	const importModule =
		options.importModule ??
		(async (url: string): Promise<PluginModuleNamespace> => {
			const imported = await import(url);
			if (imported === null || imported === undefined) {
				throw new PluginLoadError(
					"HOBO_PLUGIN_ENTRY_SHAPE",
					`${manifest.packageName}: plugin entry did not evaluate to a module object`,
				);
			}
			return imported as PluginModuleNamespace;
		});
	let moduleExports: PluginModuleNamespace;
	try {
		moduleExports = await importModule(pathToFileURL(entryPath).href);
	} catch (error) {
		if (error instanceof PluginLoadError) throw error;
		throw new PluginLoadError(
			"HOBO_PLUGIN_ENTRY_IMPORT",
			`${manifest.packageName}: cannot import plugin entry ${manifest.plugin.entry}: ${String(error)}`,
		);
	}
	if (moduleExports === null || moduleExports === undefined) {
		throw new PluginLoadError(
			"HOBO_PLUGIN_ENTRY_SHAPE",
			`${manifest.packageName}: plugin entry did not evaluate to a module object`,
		);
	}
	const exported: JsonObject = {};
	Object.assign(exported, moduleExports);
	return registerPluginExtensions(manifest, exported, options);
}

export type { HoboPluginManifest, PluginPackageManifest };
export { PluginManifestParseError };
