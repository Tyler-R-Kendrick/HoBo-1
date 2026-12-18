import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ensureHoboHome } from "@hobo/core/hobo-home";
import type { ComponentHostKind } from "./bare-metal-yard.js";
import { defaultHoboHome } from "./bare-metal-yard.js";
import { isJsonObject, isJsonString, parseJsonValue } from "./json.js";
import {
	hostToRuntimeInstallId,
	RUNTIME_INSTALL_IDS,
	type RuntimeInstallId,
	runtimeInstallIdToHost,
} from "./runtime-catalog.js";

export const INSTALLED_RUNTIMES_SCHEMA = "hobo.installed-runtimes/v1" as const;

export interface InstalledRuntimesState {
	readonly schemaVersion: typeof INSTALLED_RUNTIMES_SCHEMA;
	readonly runtimes: readonly RuntimeInstallId[];
	readonly updatedAt: string;
}

export function installedRuntimesPath(hoboHome: string): string {
	return join(hoboHome, "installed-runtimes.json");
}

export function loadInstalledRuntimes(
	hoboHome: string = defaultHoboHome(),
): InstalledRuntimesState {
	const path = installedRuntimesPath(hoboHome);
	if (!existsSync(path)) {
		return {
			schemaVersion: INSTALLED_RUNTIMES_SCHEMA,
			runtimes: ["runtime-local"],
			updatedAt: new Date(0).toISOString(),
		};
	}
	const raw = parseJsonValue(readFileSync(path, "utf8"));
	if (
		!isJsonObject(raw) ||
		raw.schemaVersion !== INSTALLED_RUNTIMES_SCHEMA ||
		!Array.isArray(raw.runtimes) ||
		!isJsonString(raw.updatedAt)
	)
		throw new TypeError("invalid installed runtime registry");
	const runtimes = raw.runtimes.map((id) => {
		const runtime = RUNTIME_INSTALL_IDS.find((installId) => installId === id);
		if (runtime === undefined)
			throw new TypeError(`unknown installed runtime: ${String(id)}`);
		return runtime;
	});
	if (!runtimes.includes("runtime-local"))
		throw new TypeError(
			"installed runtime registry must include runtime-local",
		);
	return {
		schemaVersion: INSTALLED_RUNTIMES_SCHEMA,
		runtimes: Object.freeze([...new Set(runtimes)]),
		updatedAt: raw.updatedAt,
	};
}

export function saveInstalledRuntimes(
	state: InstalledRuntimesState,
	hoboHome: string = defaultHoboHome(),
): string {
	ensureHoboHome(hoboHome);
	const path = installedRuntimesPath(hoboHome);
	writeFileSync(path, `${JSON.stringify(state, null, "\t")}\n`, "utf8");
	return path;
}

export function installRuntime(
	id: RuntimeInstallId,
	hoboHome: string = defaultHoboHome(),
): InstalledRuntimesState {
	if (!RUNTIME_INSTALL_IDS.includes(id))
		throw new TypeError(`unknown runtime install id: ${String(id)}`);
	const current = loadInstalledRuntimes(hoboHome);
	const runtimes = [...new Set([...current.runtimes, id, "runtime-local"])];
	const next: InstalledRuntimesState = {
		schemaVersion: INSTALLED_RUNTIMES_SCHEMA,
		runtimes: Object.freeze(runtimes as RuntimeInstallId[]),
		updatedAt: new Date().toISOString(),
	};
	saveInstalledRuntimes(next, hoboHome);
	return next;
}

export function installedHostKinds(
	hoboHome: string = defaultHoboHome(),
): readonly ComponentHostKind[] {
	return Object.freeze(
		loadInstalledRuntimes(hoboHome)
			.runtimes.map((id) => runtimeInstallIdToHost(id))
			.filter((h): h is ComponentHostKind => h !== undefined),
	);
}

export function isRuntimeInstalled(
	host: ComponentHostKind,
	hoboHome: string = defaultHoboHome(),
): boolean {
	const id = hostToRuntimeInstallId(host);
	return loadInstalledRuntimes(hoboHome).runtimes.includes(id);
}
