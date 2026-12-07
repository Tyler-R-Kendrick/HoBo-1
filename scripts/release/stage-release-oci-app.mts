#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	copyFileSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import {
	basename,
	dirname,
	isAbsolute,
	join,
	parse,
	relative,
	resolve,
} from "node:path";
import { turboConcurrencyArg } from "../lib/turbo-concurrency.ts";
import { packageDirsByName } from "../lib/workspace-packages.mts";
import type { ReleaseBase } from "./build-release-runtime-image.mts";
import {
	orderedSdkTarballPaths,
	type SdkArtifactManifest,
} from "./sdk-artifact-manifest.mts";
import { SDK_PACKAGES } from "./sdk-package-list.mts";

const defaultRoot = join(import.meta.dirname, "..", "..");

export type DeployStage = {
	readonly kind: "deploy";
	readonly packageName: string;
	readonly buildFilter: string;
	readonly appPath: "app";
	readonly wrappers?: readonly {
		name: string;
		entrypoint: string;
		help?: string;
	}[];
	readonly toolBinaries?: readonly string[];
	readonly drop?: readonly string[];
	readonly stub?: readonly string[];
	readonly bundle?: {
		readonly entries: readonly string[];
		readonly runtime?: readonly string[];
		readonly exclude?: readonly string[];
	};
};

type SdkStage = {
	readonly kind: "sdk";
	readonly artifactsPath: "artifacts";
};

type SiteStage = {
	readonly kind: "site";
	readonly distPath: "dist";
	readonly configPath: "httpd.conf";
};

type McpStage = {
	readonly kind: "mcp";
	readonly markerPath: ".hobo-cli-candidate";
};

export type StagedPlugin = Readonly<{
	name: string;
	packageName: string;
	roots: readonly string[];
}>;

export type PluginStage = {
	readonly kind: "plugin";
	readonly plugins: readonly StagedPlugin[];
};

export type ReleaseOciStageSpec =
	| DeployStage
	| SdkStage
	| SiteStage
	| McpStage
	| PluginStage;

const TYPESCRIPT_LOCALES = [
	"cs",
	"de",
	"es",
	"fr",
	"it",
	"ja",
	"ko",
	"pl",
	"pt-br",
	"ru",
	"tr",
	"zh-cn",
	"zh-tw",
];

export const RELEASE_OCI_STAGE_SPECS = {
	"hobo-cli": {
		kind: "deploy",
		packageName: "@hobo/cli",
		buildFilter: "@hobo/cli...",
		appPath: "app",
		wrappers: [
			{ name: "hobo", entrypoint: "dist/bin/hobo-launcher.js" },
			{ name: "hobo-mcp", entrypoint: "dist/bin/hobo-mcp.js" },
		],
		bundle: {
			entries: [
				"dist/bin/hobo-launcher.js",
				"dist/bin/hobo.js",
				"dist/bin/hobo-mcp.js",
			],
			exclude: [
				"@bytecodealliance/jco",
				"@1password/sdk",
				"@bitwarden/sdk-napi",
			],
		},
		drop: [
			"esbuild/bin/esbuild",
			"typescript/lib/_tsc.js",
			...TYPESCRIPT_LOCALES.map((locale) => `typescript/lib/${locale}`),
		],
	},
	"hobo-codegen": {
		kind: "deploy",
		packageName: "@hobo/schema-tools",
		buildFilter: "@hobo/schema-tools...",
		appPath: "app",
		bundle: {
			entries: ["dist/cli.js"],
			runtime: ["@bufbuild/protoc-gen-es"],
		},
		wrappers: [
			{
				name: "hobo-codegen",
				entrypoint: "dist/cli.js",
				help: "usage: hobo-codegen [--check] [--json] [--packages-root <path>] [--filter <package>]",
			},
		],
		toolBinaries: ["cue"],
		drop: [
			"@bufbuild/buf-linux-x64/bin/protoc-gen-buf-breaking",
			"@bufbuild/buf-linux-x64/bin/protoc-gen-buf-lint",
		],
		stub: ["typescript", "@typescript/vfs"],
	},
	"hobo-ci-serve": {
		kind: "deploy",
		packageName: "@hobo/ci-gh-actions",
		buildFilter: "@hobo/ci-gh-actions...",
		appPath: "app",
		bundle: { entries: ["dist/main.js"] },
	},
	"hobo-wasm-toolchain": {
		kind: "plugin",
		plugins: [
			{
				name: "wasm-toolchain",
				packageName: "@hobo/runtime-wasm",
				roots: ["@bytecodealliance/jco"],
			},
			{
				name: "secret-store-1password",
				packageName: "@hobo/ci",
				roots: ["@1password/sdk"],
			},
			{
				name: "secret-store-bitwarden",
				packageName: "@hobo/ci",
				roots: ["@bitwarden/sdk-napi"],
			},
		],
	},
	"hobo-sdk": { kind: "sdk", artifactsPath: "artifacts" },
	"hobo-site": { kind: "site", distPath: "dist", configPath: "httpd.conf" },
	"hobo-mcp": { kind: "mcp", markerPath: ".hobo-cli-candidate" },
} satisfies Record<string, ReleaseOciStageSpec>;

export function releaseImageBase(imageId: string): ReleaseBase {
	const kind = Object.entries(RELEASE_OCI_STAGE_SPECS).find(
		([id]) => id === imageId,
	)?.[1].kind;
	return kind === "sdk" || kind === "plugin" || kind === "site"
		? "carrier"
		: "runtime";
}

function run(root: string, command: string, args: readonly string[]): void {
	const result = spawnSync(command, args, {
		cwd: root,
		env: {
			...process.env,
			CI: "1",
			TURBO_TELEMETRY_DISABLED: "1",
		},
		encoding: "utf8",
		stdio: "inherit",
	});
	if (result.status !== 0) {
		throw new Error(
			`${command} ${args.join(" ")} failed (${result.status ?? result.error?.message})`,
		);
	}
}

export function releaseOciTurboBuildArgs(
	_root: string,
	imageFilters: readonly string[],
	env: NodeJS.ProcessEnv = process.env,
): string[] {
	if (imageFilters.length === 0)
		throw new Error("release OCI build requires at least one image filter");
	return [
		"exec",
		"turbo",
		"run",
		"build",
		...(env.HOBO_TURBO_CONCURRENCY?.trim() ? [turboConcurrencyArg(env)] : []),
		...imageFilters.map((filter) => `--filter=${filter}`),
	];
}

function turboBuild(root: string, filters: readonly string[]): void {
	run(root, "pnpm", releaseOciTurboBuildArgs(root, filters));
}

export function nodeModulesPathForPackageName(
	appDir: string,
	packageName: string,
): string {
	if (packageName.startsWith("@")) {
		const parts = packageName.split("/");
		const scope = parts[0];
		const unscoped = parts[1];
		if (parts.length !== 2 || !scope || !unscoped) {
			throw new Error(`invalid scoped package name: ${packageName}`);
		}
		return join(appDir, "node_modules", scope, unscoped);
	}
	return join(appDir, "node_modules", packageName);
}

type TarballManifest = { readonly name: string };

type MovePackageDirDeps = {
	readonly renameSync: typeof renameSync;
	readonly cpSync: typeof cpSync;
	readonly rmSync: typeof rmSync;
};

export function moveExtractedPackageDir(
	pkgDir: string,
	target: string,
	deps: MovePackageDirDeps = { renameSync, cpSync, rmSync },
): void {
	deps.rmSync(target, { recursive: true, force: true });
	mkdirSync(dirname(target), { recursive: true });
	try {
		deps.renameSync(pkgDir, target);
	} catch (error) {
		if (
			!(error instanceof Error) ||
			!("code" in error) ||
			error.code !== "EXDEV"
		) {
			throw error;
		}
		deps.cpSync(pkgDir, target, { recursive: true });
		deps.rmSync(pkgDir, { recursive: true, force: true });
	}
}

export function deployedWorkspacePackageDirs(
	appDir: string,
	workspaceName: string,
): readonly string[] {
	const dirs = new Set<string>();
	const direct = nodeModulesPathForPackageName(appDir, workspaceName);
	if (existsSync(direct)) dirs.add(realpathSync(direct));
	const virtualStore = join(appDir, "node_modules", ".pnpm");
	if (!existsSync(virtualStore)) return [...dirs];
	const entryPrefix = `${workspaceName.replace("/", "+")}@`;
	for (const entry of readdirSync(virtualStore).sort()) {
		if (!entry.startsWith(entryPrefix)) continue;
		const candidate = join(
			virtualStore,
			entry,
			"node_modules",
			...workspaceName.split("/"),
		);
		if (existsSync(candidate)) dirs.add(realpathSync(candidate));
	}
	return [...dirs];
}

function linkPackageAlias(appDir: string, name: string, target: string): void {
	const alias = nodeModulesPathForPackageName(appDir, name);
	mkdirSync(dirname(alias), { recursive: true });
	rmSync(alias, { recursive: true, force: true });
	symlinkSync(relative(dirname(alias), target), alias, "dir");
}

export function sdkOverlayExtractRoot(appDir: string): string {
	return mkdtempSync(join(appDir, ".sdk-overlay-"));
}

export function installSdkTarballsIntoApp(
	appDir: string,
	artifactsDir: string,
): void {
	const tarballs = orderedSdkTarballPaths(artifactsDir);
	const artifactsManifest: SdkArtifactManifest = JSON.parse(
		readFileSync(join(artifactsDir, "MANIFEST.json"), "utf8"),
	);
	const extractRoot = sdkOverlayExtractRoot(appDir);
	try {
		for (const [index, tarball] of tarballs.entries()) {
			const entry = artifactsManifest.packages[index];
			if (!entry || !/^@hobo\/[a-z0-9][a-z0-9._-]*$/.test(entry.workspace)) {
				throw new Error(`invalid SDK workspace package for ${tarball}`);
			}
			const slot = join(extractRoot, basename(tarball, ".tgz"));
			mkdirSync(slot, { recursive: true });
			run(appDir, "tar", ["-xzf", resolve(tarball), "-C", slot]);
			const pkgDir = join(slot, "package");
			const raw: unknown = JSON.parse(
				readFileSync(join(pkgDir, "package.json"), "utf8"),
			);
			const manifest = raw as TarballManifest;
			if (!manifest.name || manifest.name !== entry.public) {
				throw new Error(
					`SDK tarball name does not match artifact manifest: ${tarball}`,
				);
			}
			const deployed = deployedWorkspacePackageDirs(appDir, entry.workspace);
			const [primary, ...variants] =
				deployed.length > 0
					? deployed
					: [nodeModulesPathForPackageName(appDir, manifest.name)];
			if (!primary) throw new Error(`no SDK overlay target for ${tarball}`);
			for (const variant of variants) {
				rmSync(variant, { recursive: true, force: true });
				cpSync(pkgDir, variant, { recursive: true });
			}
			moveExtractedPackageDir(pkgDir, primary);
			if (deployed.length > 0) linkPackageAlias(appDir, manifest.name, primary);
			linkPackageAlias(appDir, entry.workspace, primary);
		}
	} finally {
		rmSync(extractRoot, { recursive: true, force: true });
	}
}

export type ReleaseOciStagingLocation =
	| { readonly stagingRoot: string; readonly hardlink: false }
	| {
			readonly stagingRoot: string;
			readonly hardlink: true;
			readonly storeDir: string;
	  };

type ReleaseOciStagingOptions = {
	readonly root?: string;
	readonly env?: Readonly<Record<string, string | undefined>>;
	readonly stat?: (path: string) => { readonly dev: number };
	readonly mkdir?: (path: string) => void;
	readonly processId?: number;
};

function releaseOciRunId(
	env: Readonly<Record<string, string | undefined>>,
	processId: number,
): string {
	const githubRun =
		env.GITHUB_RUN_ID && env.GITHUB_JOB
			? `${env.GITHUB_RUN_ID}-${env.GITHUB_JOB}-${env.GITHUB_RUN_ATTEMPT ?? "1"}`
			: undefined;
	return (
		env.HOBO_RELEASE_STAGING_ID ||
		githubRun ||
		`pid-${processId}`
	).replace(/[^A-Za-z0-9._-]/g, "_");
}

export function releaseOciStagingLocation(
	imageId: string,
	options: ReleaseOciStagingOptions = {},
): ReleaseOciStagingLocation {
	const root = resolve(options.root ?? defaultRoot);
	const fallback = {
		stagingRoot: join(root, "deploy/release/images/.staging", imageId),
		hardlink: false,
	} as const;
	const env = options.env ?? process.env;
	if (!env.npm_config_store_dir) return fallback;
	const storeDir = resolve(env.npm_config_store_dir);
	const stat = options.stat ?? statSync;
	const mkdir =
		options.mkdir ?? ((path: string) => mkdirSync(path, { recursive: true }));
	try {
		const storeDevice = stat(storeDir).dev;
		const storeStaging = join(storeDir, ".hobo-release-staging");
		mkdir(storeStaging);
		if (stat(storeStaging).dev !== storeDevice) return fallback;
		return {
			stagingRoot: join(
				storeStaging,
				imageId,
				releaseOciRunId(env, options.processId ?? process.pid),
			),
			hardlink: true,
			storeDir,
		};
	} catch {
		return fallback;
	}
}

export function releasePnpmStore(
	root: string,
	env: NodeJS.ProcessEnv = process.env,
): string {
	const configured = env.npm_config_store_dir?.trim();
	const which = spawnSync("sh", ["-c", "command -v pnpm || true"], {
		encoding: "utf8",
		env,
	});
	const pnpm = which.stdout?.split("\n")[0]?.trim() || "pnpm";
	const args = ["store", "path", "--silent"] as const;
	const result = spawnSync(pnpm, [...args], {
		cwd: root,
		encoding: "utf8",
		env,
		timeout: 30_000,
		maxBuffer: 4_096,
	});
	const path = result.stdout?.trim() ?? "";
	if (result.status === 0 && isAbsolute(path) && !/[\r\n\0]/u.test(path)) {
		return path;
	}
	if (configured && isAbsolute(configured) && !/[\r\n\0]/u.test(configured)) {
		return resolve(configured);
	}
	const detail = (result.stderr || result.stdout || "").trim();
	throw new Error(
		`cannot resolve the workspace pnpm store (${pnpm} ${args.join(" ")} exited ${result.status ?? "null"}${detail ? `: ${detail}` : ""})`,
	);
}

export function releaseOciDeployArgs(
	packageName: string,
	appDir: string,
	storeDir: string,
	hardlink = false,
): readonly string[] {
	if (!isAbsolute(storeDir) || /[\r\n\0]/u.test(storeDir))
		throw new Error("invalid workspace pnpm store");
	return [
		"--filter",
		packageName,
		"deploy",
		"--prod",
		"--prefer-offline",
		"--config.inject-workspace-packages=true",
		"--cpu=current",
		"--os=current",
		"--libc=current",
		"--store-dir",
		storeDir,
		...(hardlink ? ["--config.package-import-method=hardlink"] : []),
		appDir,
	];
}

export function releaseOciBundleArgs(
	root: string,
	packageDir: string,
	appDir: string,
	bundle: NonNullable<DeployStage["bundle"]>,
	overlay?: string,
): string[] {
	return [
		"--experimental-strip-types",
		"--no-warnings",
		join(root, "scripts/release/bundle-workspace-app.mts"),
		packageDir,
		appDir,
		...bundle.entries.flatMap((entry) => ["--entry", entry]),
		...(bundle.runtime ?? []).flatMap((name) => ["--runtime", name]),
		...(bundle.exclude ?? []).flatMap((name) => ["--exclude", name]),
		...(overlay === undefined ? [] : ["--overlay", overlay]),
	];
}

export function releaseOciPluginArgs(
	root: string,
	packageDir: string,
	pluginDir: string,
	roots: readonly string[],
): string[] {
	return [
		"--experimental-strip-types",
		"--no-warnings",
		join(root, "scripts/release/bundle-workspace-app.mts"),
		"--plugin",
		packageDir,
		pluginDir,
		...roots,
	];
}

function workspacePackageDir(root: string, packageName: string): string {
	const directory = packageDirsByName(root).get(packageName);
	if (directory === undefined)
		throw new Error(`no single workspace package named ${packageName}`);
	return directory;
}

export function writeSdkOverlay(overlay: string, artifactsDir: string): void {
	installSdkTarballsIntoApp(overlay, artifactsDir);
	const manifest: SdkArtifactManifest = JSON.parse(
		readFileSync(join(artifactsDir, "MANIFEST.json"), "utf8"),
	);
	writeFileSync(
		join(overlay, "sdk-overlay.json"),
		`${JSON.stringify(
			manifest.packages.map((entry) => ({
				name: entry.public,
				workspace: entry.workspace,
			})),
		)}\n`,
	);
}

export const COMPILE_CACHE_DIR = ".node-compile-cache";
export const RELEASE_IMAGE_UID = 1000;

export function compileCacheForUser(
	name: string,
	builderUid: number,
	imageUid: number,
): string {
	const suffix = `-${builderUid}`;
	return name.endsWith(suffix)
		? `${name.slice(0, -suffix.length)}-${imageUid}`
		: name;
}

export function compileCacheEnv(appDir: string) {
	return {
		NODE_COMPILE_CACHE: join(appDir, COMPILE_CACHE_DIR),
		NODE_COMPILE_CACHE_PORTABLE: "1",
	};
}

function fillCompileCache(appDir: string, entries: readonly string[]): void {
	for (const entry of entries)
		spawnSync(process.execPath, [join(appDir, entry), "--help"], {
			cwd: appDir,
			env: {
				...process.env,
				...compileCacheEnv(appDir),
				NODE_ENV: "production",
			},
			stdio: "ignore",
			timeout: 60_000,
		});
	const cache = join(appDir, COMPILE_CACHE_DIR);
	if (!existsSync(cache) || process.getuid === undefined) return;
	const builderUid = process.getuid();
	for (const name of readdirSync(cache)) {
		const target = compileCacheForUser(name, builderUid, RELEASE_IMAGE_UID);
		if (target !== name) renameSync(join(cache, name), join(cache, target));
	}
}

function bundlePackage(
	root: string,
	stagingRoot: string,
	spec: DeployStage,
	bundle: NonNullable<DeployStage["bundle"]>,
	sdkArtifactsDir: string | undefined,
): void {
	const overlay =
		sdkArtifactsDir === undefined
			? undefined
			: mkdtempSync(join(stagingRoot, ".sdk-overlay-"));
	try {
		if (overlay !== undefined && sdkArtifactsDir !== undefined)
			writeSdkOverlay(overlay, sdkArtifactsDir);
		run(
			root,
			process.execPath,
			releaseOciBundleArgs(
				root,
				workspacePackageDir(root, spec.packageName),
				join(stagingRoot, spec.appPath),
				bundle,
				overlay,
			),
		);
	} finally {
		if (overlay !== undefined)
			rmSync(overlay, { recursive: true, force: true });
	}
}

export function deployPackage(
	root: string,
	stagingRoot: string,
	spec: DeployStage,
	skipBuild: boolean,
	hardlink: boolean,
	sdkArtifactsDir?: string,
): void {
	if (!skipBuild) turboBuild(root, [spec.buildFilter]);
	const appDir = join(stagingRoot, spec.appPath);
	if (spec.bundle !== undefined) {
		bundlePackage(root, stagingRoot, spec, spec.bundle, sdkArtifactsDir);
		fillCompileCache(appDir, spec.bundle.entries);
	} else
		run(
			root,
			"pnpm",
			releaseOciDeployArgs(
				spec.packageName,
				appDir,
				releasePnpmStore(root),
				hardlink,
			),
		);
	if (sdkArtifactsDir && spec.bundle === undefined) {
		installSdkTarballsIntoApp(appDir, sdkArtifactsDir);
	}
	if (spec.drop?.length) dropPackageFiles(appDir, spec.drop);
	if (spec.stub?.length) stubPackages(appDir, spec.stub);
	if (spec.toolBinaries?.length)
		stageToolBinaries(root, appDir, spec.toolBinaries);
	if (spec.wrappers?.length) {
		const binDir = join(appDir, "bin");
		mkdirSync(binDir, { recursive: true });
		for (const wrapper of spec.wrappers) {
			const help = wrapper.help
				? `if [ "$#" -eq 1 ] && [ "$1" = "--help" ]; then\n  echo "${wrapper.help}"\n  exit 0\nfi\n`
				: "";
			const executable = join(binDir, wrapper.name);
			writeFileSync(
				executable,
				`#!/bin/sh\n${help}exec node "$(dirname "$0")/../${wrapper.entrypoint}" "$@"\n`,
				{ flag: "wx" },
			);
			chmodSync(executable, 0o755);
		}
	}
}

export function stagePlugin(
	root: string,
	stagingRoot: string,
	spec: PluginStage,
): void {
	for (const plugin of spec.plugins)
		run(
			root,
			process.execPath,
			releaseOciPluginArgs(
				root,
				workspacePackageDir(root, plugin.packageName),
				join(stagingRoot, "plugins", plugin.name),
				plugin.roots,
			),
		);
}

function stagedPackageDir(modules: string, name: string): string | undefined {
	const linked = join(modules, ...name.split("/"));
	if (existsSync(linked)) return realpathSync(linked);
	const store = join(modules, ".pnpm");
	if (!existsSync(store)) return undefined;
	for (const entry of readdirSync(store)) {
		const candidate = join(store, entry, "node_modules", ...name.split("/"));
		if (existsSync(candidate)) return realpathSync(candidate);
	}
	return undefined;
}

export function dropPackageFiles(
	appDir: string,
	drop: readonly string[],
): void {
	const modules = join(appDir, "node_modules");
	for (const path of drop) {
		const parts = path.split("/");
		const nameParts = path.startsWith("@") ? 2 : 1;
		const dir = stagedPackageDir(modules, parts.slice(0, nameParts).join("/"));
		const target =
			dir === undefined ? undefined : join(dir, ...parts.slice(nameParts));
		if (target === undefined || !existsSync(target))
			throw new Error(`release drop path is not staged: ${path}`);
		rmSync(target, { recursive: true });
	}
	const bin = join(modules, ".bin");
	if (!existsSync(bin)) return;
	for (const name of readdirSync(bin))
		if (!existsSync(join(bin, name))) rmSync(join(bin, name));
}

export function stubPackageModule(name: string): string {
	return `module.exports = Object.create(new Proxy({}, { get: (_target, key) => { if (key === "__esModule" || typeof key === "symbol") return undefined; throw new Error(${JSON.stringify(`${name} is not shipped in this image`)}); } }));\n`;
}

export function stubPackages(appDir: string, names: readonly string[]): void {
	const modules = join(appDir, "node_modules");
	for (const name of names) {
		const dir = stagedPackageDir(modules, name);
		if (dir === undefined)
			throw new Error(`release stub package is not staged: ${name}`);
		const { version } = JSON.parse(
			readFileSync(join(dir, "package.json"), "utf8"),
		);
		rmSync(dir, { recursive: true });
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "package.json"),
			`${JSON.stringify({ name, version, main: "index.cjs" })}\n`,
		);
		writeFileSync(join(dir, "index.cjs"), stubPackageModule(name));
	}
	const bin = join(modules, ".bin");
	if (!existsSync(bin)) return;
	for (const entry of readdirSync(bin))
		if (!existsSync(join(bin, entry))) rmSync(join(bin, entry));
}

export function pinnedToolBinary(root: string, tool: string): string {
	const result = spawnSync("mise", ["which", tool], {
		cwd: root,
		encoding: "utf8",
	});
	const path = result.stdout.trim();
	if (result.status !== 0 || !path)
		throw new Error(
			`release OCI: ${tool} is not installed from mise.lock (mise which ${tool}: ${result.stderr.trim()})`,
		);
	return realpathSync(path);
}

function stageToolBinaries(
	root: string,
	appDir: string,
	tools: readonly string[],
): void {
	const binDir = join(appDir, "bin");
	mkdirSync(binDir, { recursive: true });
	for (const tool of tools) {
		const target = join(binDir, tool);
		copyFileSync(pinnedToolBinary(root, tool), target);
		chmodSync(target, 0o755);
	}
}

function stageSdk(
	root: string,
	stagingRoot: string,
	spec: SdkStage,
	skipBuild: boolean,
): void {
	if (!skipBuild) turboBuild(root, SDK_PACKAGES);
	run(root, "node", [
		"--no-warnings",
		join(root, "scripts/release/stage-sdk-artifacts.mts"),
		join(stagingRoot, spec.artifactsPath),
	]);
}

function stageSite(
	root: string,
	stagingRoot: string,
	spec: SiteStage,
	skipBuild: boolean,
): void {
	if (!skipBuild) turboBuild(root, ["@hobo/site..."]);
	const siteDist = join(root, "apps/site/dist");
	if (!existsSync(siteDist)) {
		throw new Error(
			`site build output missing: ${siteDist}; run the full @hobo/site Turbo build before staging`,
		);
	}
	cpSync(siteDist, join(stagingRoot, spec.distPath), {
		recursive: true,
	});
	cpSync(
		join(root, "deploy/release/images/hobo-site/httpd.conf"),
		join(stagingRoot, spec.configPath),
	);
}

const DEPLOY_CONTEXT_NOISE = [
	"app/**/*.map",
	"app/pnpm-lock.yaml",
	"app/node_modules/**/*.d.ts",
	"app/node_modules/**/*.d.mts",
	"app/node_modules/**/*.d.cts",
	"!app/node_modules/**/@hobo/**/*.d.ts",
	"!app/node_modules/**/@hobo/**/*.d.mts",
	"!app/node_modules/**/@hobo/**/*.d.cts",
	"app/node_modules/**/src/**/*.ts",
	"app/node_modules/**/src/**/*.tsx",
	"!app/node_modules/**/@hobo/**/*.ts",
	"!app/node_modules/**/@hobo/**/*.tsx",
	"app/**/dist/**/*.d.ts",
	"app/**/dist/**/*.d.mts",
	"app/**/dist/**/*.d.cts",
	"app/**/*.tsbuildinfo",
	"app/**/test/**",
	"app/**/__tests__/**",
	"app/**/README.md",
	"app/**/readme.md",
	"app/**/CHANGELOG.md",
	"app/**/HISTORY.md",
	"app/**/DESIGN.md",
	"app/node_modules/**/.github/**",
	"app/node_modules/**/docs/**",
	"app/node_modules/**/*.flow",
	"app/node_modules/**/*.c",
	"app/node_modules/**/*.h",
	"app/node_modules/**/*.cc",
	"app/node_modules/**/@distilled.cloud/*/src/**",
	"app/node_modules/**/typescript/lib/*/diagnosticMessages.generated.json",
	"app/node_modules/**/typescript/lib/tsserver.js",
	"app/node_modules/**/typescript/lib/tsserverlibrary.js",
	"app/node_modules/**/sql.js/dist/*-debug.js",
	"app/node_modules/**/sql.js/dist/*-debug.wasm",
	"app/node_modules/**/vitest/**",
	"app/node_modules/**/@vitest/**",
	"app/node_modules/**/@types/**",
	"app/node_modules/**/@bufbuild/buf/bin/protoc-gen-buf-breaking",
	"app/node_modules/**/@bufbuild/buf/bin/protoc-gen-buf-lint",
	"app/node_modules/**/bin/protoc-gen-buf-breaking",
	"app/node_modules/**/bin/protoc-gen-buf-lint",
	"app/node_modules/**/typescript/lib/tsc.js",
	"app/node_modules/**/typescript/lib/_tsc.js",
	"app/node_modules/**/typescript/lib/typingsInstaller.js",
	"app/node_modules/**/typescript/lib/watchGuard.js",
	"app/node_modules/**/@rivetkit/engine-cli-linux-x64-musl/**",
	"app/node_modules/**/@libsql/linux-x64-musl/**",
	"app/node_modules/**/@bytecodealliance/componentize-js/lib/*.debug.wasm",
	"app/node_modules/**/@cloudflare/workerd-linux-64/**",
	"app/node_modules/**/@rolldown/**",
	"app/node_modules/**/@img/sharp-libvips-*/**",
	"app/node_modules/**/@img/sharp-*/**",
	"app/node_modules/**/lightningcss-*/**",
	"app/node_modules/**/@electric-sql/pglite/**",
	"app/node_modules/**/@openai/codex/**",
	"app/node_modules/**/@github/copilot-linux-x64/**",
] as const;

export function releaseOciDockerignore(spec: ReleaseOciStageSpec): string {
	switch (spec.kind) {
		case "deploy":
			return `${[
				"*",
				"!.dockerignore",
				"!app/",
				"!app/**",
				"!app/bin/",
				"!app/bin/**",
				...DEPLOY_CONTEXT_NOISE,
			].join("\n")}\n`;
		case "sdk":
			return "*\n!.dockerignore\n!artifacts/\n!artifacts/**\n";
		case "site":
			return "*\n!.dockerignore\n!dist/\n!dist/**\n!httpd.conf\n";
		case "mcp":
			return `*\n!.dockerignore\n!${spec.markerPath}\n`;
		case "plugin":
			return "*\n!.dockerignore\n!plugins/\n!plugins/**\n";
	}
}

const REGEXP_SPECIAL = new Set("\\^$.|+()[]{}");

function dockerignoreRuleMatcher(rule: string): RegExp {
	let source = "";
	for (let index = 0; index < rule.length; index++) {
		const char = rule.charAt(index);
		if (char === "*" && rule.charAt(index + 1) === "*") {
			index++;
			if (rule.charAt(index + 1) === "/") {
				index++;
				source += "(?:.*/)?";
			} else source += ".*";
		} else if (char === "*") source += "[^/]*";
		else if (char === "?") source += "[^/]";
		else source += REGEXP_SPECIAL.has(char) ? `\\${char}` : char;
	}
	return new RegExp(`^${source}$`, "u");
}

export function releaseOciDockerignoreExcludes(
	dockerignore: string,
	path: string,
): boolean {
	const segments = path.split("/").filter(Boolean);
	const candidates = segments.map((_, index) =>
		segments.slice(0, index + 1).join("/"),
	);
	let excluded = false;
	for (const line of dockerignore.split("\n")) {
		const rule = line.trim();
		if (rule === "" || rule.startsWith("#")) continue;
		const keep = rule.startsWith("!");
		const matcher = dockerignoreRuleMatcher(
			(keep ? rule.slice(1) : rule).replace(/\/+$/u, ""),
		);
		if (candidates.some((candidate) => matcher.test(candidate)))
			excluded = !keep;
	}
	return excluded;
}

export function releaseOciAffectedImageIds(
	env: Readonly<Record<string, string | undefined>> = process.env,
): readonly string[] | undefined {
	const value = env.HOBO_RELEASE_OCI_AFFECTED_IMAGE_IDS;
	if (value === undefined) return undefined;
	return value.split(/\s+/).filter(Boolean);
}

export function stageReleaseOciApp(
	imageId: string,
	stagingRoot: string,
	options: {
		root?: string;
		skipBuild?: boolean;
		hardlink?: boolean;
		sdkArtifactsDir?: string;
		cliCandidateRef?: string;
		env?: Readonly<Record<string, string | undefined>>;
	} = {},
): void {
	const spec = Object.entries(RELEASE_OCI_STAGE_SPECS).find(
		([id]) => id === imageId,
	)?.[1];
	if (!spec) throw new Error(`unknown release image id: ${imageId}`);
	const root = options.root ?? defaultRoot;
	const affectedImageIds = releaseOciAffectedImageIds(options.env);
	if (affectedImageIds && !affectedImageIds.includes(imageId)) {
		throw new Error(
			`release image ${imageId} is not in HOBO_RELEASE_OCI_AFFECTED_IMAGE_IDS; refusing to stage an unaffected image`,
		);
	}
	const output = resolve(stagingRoot);
	if (output === parse(output).root || output === root) {
		throw new Error(`refusing unsafe staging root: ${output}`);
	}
	rmSync(output, { recursive: true, force: true });
	mkdirSync(output, { recursive: true });

	switch (spec.kind) {
		case "deploy":
			deployPackage(
				root,
				output,
				spec,
				options.skipBuild ?? false,
				options.hardlink ?? false,
				options.sdkArtifactsDir ??
					(process.env.HOBO_SDK_ARTIFACTS_DIR?.trim() || undefined),
			);
			break;
		case "sdk":
			stageSdk(root, output, spec, options.skipBuild ?? false);
			break;
		case "site":
			stageSite(root, output, spec, options.skipBuild ?? false);
			break;
		case "plugin":
			stagePlugin(root, output, spec);
			break;
		case "mcp":
			writeFileSync(
				join(output, spec.markerPath),
				`${options.cliCandidateRef ?? "hobo-cli:candidate"}\n`,
			);
			break;
	}
	writeFileSync(join(output, ".dockerignore"), releaseOciDockerignore(spec));
}

function main(): void {
	const [imageId, stagingRoot] = process.argv.slice(2);
	if (!imageId || !stagingRoot) {
		console.error(
			"usage: node scripts/release/stage-release-oci-app.mts <image-id> <staging-root>",
		);
		process.exit(2);
	}
	stageReleaseOciApp(imageId, stagingRoot);
}

if (import.meta.url === `file://${process.argv[1]}`) {
	main();
}
