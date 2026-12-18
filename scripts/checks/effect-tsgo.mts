#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	listPackageDirs,
	packageDirFor,
	packageNameOf,
} from "../lib/workspace-packages.mts";

export type PackageManifestSummary = Readonly<{
	name?: string;
	dependencies?: Readonly<Record<string, string>>;
	devDependencies?: Readonly<Record<string, string>>;
	peerDependencies?: Readonly<Record<string, string>>;
}>;

export type EffectTsgoTarget = Readonly<{
	packageDir: string;
	tsconfigPath: string;
}>;

const EFFECT_DEPENDENCY_PREFIXES = ["effect", "@effect/", "@alchemy.run/"];

const GLOBAL_EFFECT_INPUTS = [
	"tools/effect-tsgo/package.json",
	"scripts/checks/effect-tsgo.mts",
	"tsconfig.base.json",
	"tsconfig.json",
] as const;

export function isGlobalEffectInput(filePath: string): boolean {
	const normalized = toPosix(filePath).replace(/^\.\//u, "");
	return GLOBAL_EFFECT_INPUTS.some((entry) => entry === normalized);
}

function toPosix(pathValue: string): string {
	return pathValue.replaceAll("\\", "/");
}

function isEffectDependency(name: string): boolean {
	if (name === "effect" || name === "alchemy") return true;
	return EFFECT_DEPENDENCY_PREFIXES.some((prefix) => name.startsWith(prefix));
}

export function packageUsesEffect(packageJsonPath: string): boolean {
	if (!existsSync(packageJsonPath)) return false;
	const parsed: PackageManifestSummary = JSON.parse(
		readFileSync(packageJsonPath, "utf8"),
	);
	const depNames = [
		...Object.keys(parsed.dependencies ?? {}),
		...Object.keys(parsed.devDependencies ?? {}),
		...Object.keys(parsed.peerDependencies ?? {}),
	];
	return depNames.some(isEffectDependency);
}

const DEFAULT_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

const WORKSPACE_PACKAGE_ROOTS = [
	"packages",
	"examples",
	"apps",
	"tools",
] as const;

export function workspaceDirForPath(
	filePath: string,
	rootDir: string = DEFAULT_ROOT,
): string | undefined {
	const normalized = toPosix(filePath).replace(/^\.\//u, "");
	if (
		!WORKSPACE_PACKAGE_ROOTS.some((root) => normalized.startsWith(`${root}/`))
	)
		return undefined;
	return packageDirFor(normalized, { root: rootDir });
}

function walkWorkspacePackageDirs(
	absDir: string,
	relDir: string,
	packageDirs: Set<string>,
): void {
	const pkgJson = join(absDir, "package.json");
	if (existsSync(pkgJson)) {
		packageDirs.add(relDir);
		return;
	}
	let entries: string[];
	try {
		entries = readdirSync(absDir);
	} catch {
		return;
	}
	for (const name of entries) {
		if (name === "node_modules" || name.startsWith(".")) continue;
		const childAbs = join(absDir, name);
		try {
			if (!statSync(childAbs).isDirectory()) continue;
		} catch {
			continue;
		}
		walkWorkspacePackageDirs(childAbs, `${relDir}/${name}`, packageDirs);
	}
}

function discoverWorkspacePackageDirs(rootDir: string): readonly string[] {
	const packageDirs = new Set<string>();
	for (const relRoot of WORKSPACE_PACKAGE_ROOTS) {
		const absRoot = join(rootDir, relRoot);
		if (!existsSync(absRoot)) continue;
		let entries: string[];
		try {
			entries = readdirSync(absRoot);
		} catch {
			continue;
		}
		for (const name of entries) {
			if (name === "node_modules" || name.startsWith(".")) continue;
			const childAbs = join(absRoot, name);
			try {
				if (!statSync(childAbs).isDirectory()) continue;
			} catch {
				continue;
			}
			walkWorkspacePackageDirs(childAbs, `${relRoot}/${name}`, packageDirs);
		}
	}
	return [...packageDirs].sort();
}

function effectTsgoTargetsForPackageDirs(
	rootDir: string,
	packageDirs: readonly string[],
): readonly EffectTsgoTarget[] {
	const targets: EffectTsgoTarget[] = [];
	for (const packageDir of packageDirs) {
		const absPkgDir = join(rootDir, packageDir);
		const pkgJson = join(absPkgDir, "package.json");
		const tsconfig = join(absPkgDir, "tsconfig.json");
		if (!existsSync(tsconfig)) continue;
		if (!packageUsesEffect(pkgJson)) continue;
		targets.push({
			packageDir,
			tsconfigPath: toPosix(join(packageDir, "tsconfig.json")),
		});
	}
	return targets;
}

export function listAllEffectTsgoTargets(
	rootDir: string,
): readonly EffectTsgoTarget[] {
	return effectTsgoTargetsForPackageDirs(
		rootDir,
		discoverWorkspacePackageDirs(rootDir),
	);
}

export function selectEffectTsgoTargets(
	rootDir: string,
	changedFiles: readonly string[],
): readonly EffectTsgoTarget[] {
	if (changedFiles.some(isGlobalEffectInput)) {
		return listAllEffectTsgoTargets(rootDir);
	}
	const packageDirs = new Set<string>();
	for (const file of changedFiles) {
		const pkgDir = workspaceDirForPath(file, rootDir);
		if (pkgDir !== undefined) {
			packageDirs.add(pkgDir);
		}
	}
	return effectTsgoTargetsForPackageDirs(rootDir, [...packageDirs].sort());
}

export type ChangedFilesRead =
	| Readonly<{ ok: true; files: readonly string[] }>
	| Readonly<{ ok: false }>;

export function readChangedFiles(
	rootDir: string,
	mode: { readonly staged: boolean; readonly base: string | undefined },
): ChangedFilesRead {
	const gitArgs = mode.staged
		? ["diff", "--cached", "--name-only", "--diff-filter=ACMR"]
		: mode.base !== undefined
			? ["diff", "--name-only", "--diff-filter=ACMR", `${mode.base}...HEAD`]
			: ["diff", "--name-only", "--diff-filter=ACMR", "HEAD"];
	const result = spawnSync("git", gitArgs, {
		cwd: rootDir,
		encoding: "utf8",
		shell: false,
	});
	if (result.status !== 0) {
		return { ok: false };
	}
	return {
		ok: true,
		files: result.stdout
			.split(/\r?\n/u)
			.map((line) => line.trim())
			.filter((line) => line.length > 0),
	};
}

function effectTsgoBin(rootDir: string): string {
	const binName =
		process.platform === "win32" ? "effect-tsgo.cmd" : "effect-tsgo";
	return join(rootDir, "tools", "effect-tsgo", "node_modules", ".bin", binName);
}

function buildWorkspaceDepsForTargets(
	rootDir: string,
	targets: readonly EffectTsgoTarget[],
): number {
	const args = ["exec", "turbo", "run", "build", "--output-logs=errors-only"];
	for (const target of targets) {
		args.push(`--filter=./${target.packageDir}^...`);
	}
	const result = spawnSync("pnpm", args, {
		cwd: rootDir,
		stdio: "inherit",
		shell: false,
	});
	return result.status ?? 1;
}

function runEffectTsgoForTarget(
	rootDir: string,
	bin: string,
	target: EffectTsgoTarget,
): number {
	const result = spawnSync(
		bin,
		["tsc", "-p", target.tsconfigPath, "--noEmit"],
		{
			cwd: rootDir,
			stdio: "inherit",
			shell: false,
		},
	);
	return result.status ?? 1;
}

function parseExplicitPackages(argv: readonly string[]): readonly string[] {
	const explicit: string[] = [];
	for (const arg of argv) {
		if (!arg.startsWith("--packages=")) continue;
		const raw = arg.slice("--packages=".length);
		for (const item of raw.split(",")) {
			const trimmed = item.trim();
			if (trimmed.length > 0) explicit.push(trimmed);
		}
	}
	return explicit;
}

export function resolveExplicitPackagePaths(
	rootDir: string,
	rawNames: readonly string[],
): readonly string[] {
	const packageDirs = listPackageDirs(rootDir).filter((dir) =>
		/^(?:packages|apps|tools)\//u.test(dir),
	);
	const names = new Map(
		packageDirs.map((dir) => [dir, packageNameOf(dir, rootDir)] as const),
	);
	return rawNames.map((entry) => {
		const normalized = toPosix(entry).replace(/^\.\//u, "");
		if (workspaceDirForPath(normalized, rootDir) === normalized)
			return normalized;
		const byName =
			packageDirs.find((dir) => names.get(dir) === normalized) ??
			packageDirs.find((dir) => names.get(dir) === `@hobo/${normalized}`) ??
			packageDirs.find((dir) => dir.split("/").at(-1) === normalized);
		if (byName !== undefined) return byName;
		return normalized;
	});
}

function main(argv: readonly string[]): number {
	const rootArg = argv
		.find((arg) => arg.startsWith("--root="))
		?.slice("--root=".length);
	const rootDir =
		rootArg === undefined || rootArg === ""
			? join(dirname(fileURLToPath(import.meta.url)), "..", "..")
			: resolve(rootArg);
	const staged = argv.includes("--staged");
	const base = argv
		.find((arg) => arg.startsWith("--base="))
		?.slice("--base=".length);
	const explicitPackages = parseExplicitPackages(argv);
	const changed =
		explicitPackages.length > 0
			? {
					ok: true as const,
					files: resolveExplicitPackagePaths(rootDir, explicitPackages),
				}
			: readChangedFiles(rootDir, { staged, base });
	if (!changed.ok) {
		console.error("effect-tsgo: git failed to list changed files");
		return 2;
	}
	const targets = selectEffectTsgoTargets(rootDir, changed.files);
	const globalInputTouched = changed.files.some(isGlobalEffectInput);

	if (targets.length === 0) {
		if (explicitPackages.length > 0) {
			console.error(
				`effect-tsgo: explicit --packages matched no Effect/Alchemy package(s): ${explicitPackages.join(", ")}`,
			);
			return 1;
		}
		if (globalInputTouched) {
			console.error(
				"effect-tsgo: Effect checker or root TypeScript config changed but no Effect/Alchemy workspace targets were found",
			);
			return 1;
		}
		console.log("effect-tsgo: ok (no impacted Effect/Alchemy packages)");
		return 0;
	}

	const bin = effectTsgoBin(rootDir);
	if (!existsSync(bin)) {
		console.error(
			`effect-tsgo: binary not found at ${bin}; run pnpm install first`,
		);
		return 1;
	}

	const buildStatus = buildWorkspaceDepsForTargets(rootDir, targets);
	if (buildStatus !== 0) {
		console.error("effect-tsgo: workspace dependency build failed");
		return buildStatus;
	}

	let failed = 0;
	for (const target of targets) {
		console.log(`effect-tsgo: checking ${target.tsconfigPath}`);
		const status = runEffectTsgoForTarget(rootDir, bin, target);
		if (status !== 0) {
			failed += 1;
		}
	}
	if (failed > 0) {
		console.error(`effect-tsgo: ${failed}/${targets.length} package(s) failed`);
		return 1;
	}
	console.log(`effect-tsgo: ok (${targets.length} package(s) clean)`);
	return 0;
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
	process.exit(main(process.argv.slice(2)));
}
