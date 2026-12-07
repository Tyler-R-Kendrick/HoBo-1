import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { GIT_OUTPUT_MAX_BUFFER } from "./git-output.ts";
import { defaultShards, type LintEngine } from "./lint-cache.mts";

const OXLINT_SOURCE = /\.(?:[cm]?[jt]s|[jt]sx|astro|vue|svelte)$/u;
const BIOME_PROJECT_SCOPE =
	/"domains"|noPrivateImports|noImportCycles|noUnresolvedImports|noFloatingPromises|noMisusedPromises|noUndeclaredDependencies|noDeprecatedImports/u;

function trackedUnder(root: string, prefix: string): string[] {
	const result = spawnSync("git", ["ls-files", "-z", "--", prefix], {
		cwd: root,
		encoding: "utf8",
		maxBuffer: GIT_OUTPUT_MAX_BUFFER,
	});
	return result.status === 0 ? result.stdout.split("\0").filter(Boolean) : [];
}

function biomeConfigs(root: string): string[] {
	const result = spawnSync(
		"git",
		[
			"ls-files",
			"-z",
			"--",
			"biome.json",
			"biome.jsonc",
			"**/biome.json",
			"**/biome.jsonc",
		],
		{ cwd: root, encoding: "utf8", maxBuffer: GIT_OUTPUT_MAX_BUFFER },
	);
	return result.status === 0
		? result.stdout.split("\0").filter(Boolean)
		: ["biome.json"];
}

function underAny(prefixes: readonly string[]) {
	return (file: string) => prefixes.some((prefix) => file.startsWith(prefix));
}

const UNIX_FINDING = /^(.+?):\d+:\d+: /u;
const GITHUB_ERROR = /^::error [^:]*?file=([^,:]+)/u;
const OXLINT_SUMMARY = /^\d+ problems?$/mu;
const BIOME_SUMMARY =
	/Some errors were emitted while (?:running checks|formatting)/u;

function findingsByFile(pattern: RegExp) {
	return (output: string): ReadonlyMap<string, string> => {
		const findings = new Map<string, string>();
		for (const line of output.split(/\r?\n/u)) {
			const file = pattern.exec(line)?.[1]?.split(path.sep).join("/");
			if (file === undefined) continue;
			findings.set(file, `${findings.get(file) ?? ""}${line}\n`);
		}
		return findings;
	};
}

export function slopEngine(root: string, oxlint: string): LintEngine {
	return {
		name: "slop",
		fingerprintFiles: [
			"oxlint.config.ts",
			".gitignore",
			"node_modules/oxlint/package.json",
			"node_modules/@oxlint/plugins/package.json",
			...trackedUnder(root, "tools/oxlint"),
		],
		selects: (file) => OXLINT_SOURCE.test(file),
		bypassCache: false,
		shards: defaultShards(),
		command: (files) => [
			oxlint,
			"--format=unix",
			"--threads=1",
			"--deny-warnings",
			"--no-error-on-unmatched-pattern",
			...files,
		],
		findingsByFile: findingsByFile(UNIX_FINDING),
		completed: (status, output) =>
			status === 0 || (status === 1 && OXLINT_SUMMARY.test(output)),
	};
}

function biomeEngine(
	root: string,
	name: string,
	verb: "check" | "format",
	prefixes: readonly string[],
): LintEngine {
	const biome = path.join(root, "node_modules", ".bin", "biome");
	const configs = biomeConfigs(root);
	const projectScoped = configs.some((config) => {
		const absolute = path.join(root, config);
		return (
			existsSync(absolute) &&
			BIOME_PROJECT_SCOPE.test(readFileSync(absolute, "utf8"))
		);
	});
	const common = [
		"--files-ignore-unknown=true",
		"--no-errors-on-unmatched",
		"--max-diagnostics=none",
	];
	return {
		name,
		fingerprintFiles: [
			...configs,
			".editorconfig",
			"node_modules/@biomejs/biome/package.json",
		],
		selects: underAny(prefixes),
		bypassCache: projectScoped,
		shards: 1,
		command: (files) => [biome, verb, "--reporter=github", ...common, ...files],
		findingsByFile: findingsByFile(GITHUB_ERROR),
		completed: (status, output) =>
			status === 0 || (status === 1 && BIOME_SUMMARY.test(output)),
	};
}

export const ENGINES = new Map([
	[
		"slop",
		(root: string) =>
			slopEngine(root, path.join(root, "node_modules", ".bin", "oxlint")),
	],
	[
		"biome",
		(root: string) =>
			biomeEngine(root, "biome", "check", ["packages/", "apps/", "tools/"]),
	],
	[
		"format",
		(root: string) =>
			biomeEngine(root, "format", "format", ["scripts/", "test/"]),
	],
]);
