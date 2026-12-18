#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import {
	isArray,
	isObject,
	isString,
	parseUnknownJson,
} from "../lib/pins-json.ts";
import { releaseSemverFromEnv } from "../lib/release-version.mts";
import { turboConcurrencyArg } from "../lib/turbo-concurrency.ts";
import { packageDirsByName } from "../lib/workspace-packages.mts";
import { bundleDistributions } from "./bundle-distribution.mts";
import type { SdkArtifactManifest } from "./sdk-artifact-manifest.mts";
import { SDK_PACKAGES } from "./sdk-package-list.mts";

const root = join(import.meta.dirname, "..", "..");

export type { SdkArtifactManifest } from "./sdk-artifact-manifest.mts";
export { orderedSdkTarballPaths } from "./sdk-artifact-manifest.mts";
export { SDK_PACKAGES };

export function sdkReleaseVersion(
	env: NodeJS.ProcessEnv = process.env,
): string {
	const version = releaseSemverFromEnv(env);
	return version === "dev" ? "0.0.0-dev" : version;
}

export function releaseSdkTurboBuildArgv(
	env: NodeJS.ProcessEnv = process.env,
): string[] {
	const filters = SDK_PACKAGES.map((pkg) => `--filter=${pkg}`);
	return [
		"exec",
		"turbo",
		"run",
		"build",
		turboConcurrencyArg(env),
		...filters,
	];
}

export function buildReleaseSdkPackages(
	env: NodeJS.ProcessEnv = process.env,
): void {
	const result = spawnSync("pnpm", releaseSdkTurboBuildArgv(env), {
		cwd: root,
		stdio: "inherit",
		env: process.env,
	});
	if (result.status !== 0) {
		throw new Error("turbo build failed for SDK allowlist before npm pack");
	}
}

let workspaceDirsByName: ReadonlyMap<string, string | undefined> | undefined;

export function findPackageDir(name: string): string {
	workspaceDirsByName ??= packageDirsByName(root);
	const dir = workspaceDirsByName.get(name);
	if (dir === undefined) throw new Error(`package dir not found for ${name}`);
	return join(root, dir);
}

export function verifyStagedSdkArtifacts(outDir: string): void {
	outDir = resolve(outDir);
	const result = spawnSync(
		process.execPath,
		[
			"--experimental-strip-types",
			join(root, "scripts/release/verify-cli-sdk-artifacts.mts"),
			outDir,
			root,
		],
		{ cwd: root, stdio: "inherit" },
	);
	if (result.error || result.status !== 0) {
		rmSync(join(outDir, "MANIFEST.json"), { force: true });
		throw new Error(
			`SDK artifact verification failed: ${result.error?.message ?? `exit ${result.status ?? result.signal}`}`,
		);
	}
}

type StagedPackage = {
	workspaceName: string;
	pkgDir: string;
	staged: { name: string };
};

function stageOnePackage(
	packDir: string,
	pkg: StagedPackage,
): SdkArtifactManifest["packages"][number] {
	const { workspaceName, pkgDir, staged } = pkg;
	const pack = spawnSync(
		"npm",
		["pack", "--ignore-scripts", "--pack-destination", packDir, "--json"],
		{
			cwd: pkgDir,
			encoding: "utf8",
		},
	);
	if (pack.status !== 0) {
		throw new Error(
			`npm pack failed for ${workspaceName}: ${pack.stderr || pack.stdout || pack.error?.message}`,
		);
	}
	const parsed = parseUnknownJson(JSON.parse(pack.stdout));
	const entry = isArray(parsed) ? parsed[0] : undefined;
	if (!isObject(entry) || !isString(entry.filename) || !entry.filename)
		throw new Error(`npm pack produced no tarball for ${workspaceName}`);
	const file = entry.filename;
	return {
		workspace: workspaceName,
		public: staged.name,
		file,
	};
}

const PACK_CONCURRENCY = 4;
export async function runBoundedSdkTasks<T>(
	count: number,
	limit: number,
	task: (index: number) => Promise<T>,
): Promise<T[]> {
	if (!Number.isInteger(limit) || limit < 1)
		throw new Error("invalid SDK worker limit");
	let next = 0;
	let failure: unknown;
	const results: T[] = [];
	const worker = async (): Promise<void> => {
		while (failure === undefined) {
			const index = next++;
			if (index >= count) return;
			try {
				results[index] = await task(index);
			} catch (error) {
				failure = error ?? new Error("SDK worker failed");
			}
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, count) }, worker));
	if (failure !== undefined) throw failure;
	return results;
}

async function runPackWorkers(
	outDir: string,
	packages: StagedPackage[],
	limit: number,
): Promise<void> {
	const staging = join(outDir, ".staging");
	const workDir = mkdtempSync(join(staging, ".pack-workers-"));
	try {
		const results = await runBoundedSdkTasks(
			packages.length,
			limit,
			async (index) => {
				const packDir = join(workDir, String(index));
				mkdirSync(packDir);
				const resultPath = join(packDir, "result.json");
				const status = await new Promise<number>((done) => {
					const child = spawn(
						process.execPath,
						[
							"--experimental-strip-types",
							"--no-warnings",
							import.meta.filename,
							"--pack-one",
							outDir,
							JSON.stringify(packages[index]),
							resultPath,
							packDir,
						],
						{ cwd: root, stdio: "inherit" },
					);
					child.on("error", () => done(1));
					child.on("close", (code) => done(code ?? 1));
				});
				if (status !== 0)
					throw new Error(
						`SDK package staging failed for ${packages[index]?.workspaceName}`,
					);
				const result: SdkArtifactManifest["packages"][number] = JSON.parse(
					readFileSync(resultPath, "utf8"),
				);
				if (
					!result.file?.endsWith(".tgz") ||
					basename(result.file) !== result.file
				)
					throw new Error("invalid SDK tarball filename");
				return result;
			},
		);
		if (new Set(results.map((result) => result.file)).size !== results.length)
			throw new Error("SDK packages produced duplicate tarball names");
		for (const [index, result] of results.entries())
			renameSync(
				join(workDir, String(index), result.file),
				join(outDir, result.file),
			);
		writeFileSync(join(staging, "results.json"), JSON.stringify(results));
	} finally {
		rmSync(workDir, { recursive: true, force: true });
	}
}

export function stageSdkArtifactsDir(
	outDir: string,
	{ skipBuild = false } = {},
): SdkArtifactManifest {
	outDir = resolve(outDir);
	rmSync(join(outDir, "MANIFEST.json"), { force: true });
	const semver = sdkReleaseVersion();
	if (!skipBuild) buildReleaseSdkPackages();
	mkdirSync(outDir, { recursive: true });
	const manifest: SdkArtifactManifest = {
		version: semver,
		packages: [],
	};
	const staging = join(outDir, ".staging");
	rmSync(staging, { recursive: true, force: true });
	mkdirSync(staging, { recursive: true });
	const packages = bundleDistributions(root, staging, semver);
	const resultsPath = join(staging, "results.json");
	rmSync(resultsPath, { force: true });
	const workers = spawnSync(
		process.execPath,
		[
			"--experimental-strip-types",
			"--no-warnings",
			import.meta.filename,
			"--pack-all",
			outDir,
			String(PACK_CONCURRENCY),
		],
		{
			cwd: root,
			input: JSON.stringify(packages),
			stdio: ["pipe", "inherit", "inherit"],
		},
	);
	if (workers.error) throw workers.error;
	if (workers.status !== 0) throw new Error("SDK package staging failed");
	try {
		manifest.packages = JSON.parse(readFileSync(resultsPath, "utf8"));
	} finally {
		rmSync(staging, { recursive: true, force: true });
	}
	writeFileSync(
		join(outDir, "MANIFEST.json"),
		`${JSON.stringify(manifest, null, 2)}\n`,
	);
	verifyStagedSdkArtifacts(outDir);
	return manifest;
}

function main(): void {
	const outDir = process.argv[2];
	if (outDir === "--pack-one") {
		const [dir, serialized, resultPath, packDir] = process.argv.slice(3);
		if (!dir || !serialized || !resultPath || !packDir)
			throw new Error("missing SDK package worker arguments");
		const pkg: StagedPackage = JSON.parse(serialized);
		const result = stageOnePackage(packDir, pkg);
		writeFileSync(resultPath, JSON.stringify(result));
		return;
	}
	if (outDir === "--pack-all") {
		const [dir, limit] = process.argv.slice(3);
		const serialized = readFileSync(0, "utf8");
		if (!dir || !serialized)
			throw new Error("missing SDK worker group arguments");
		runPackWorkers(dir, JSON.parse(serialized), Number(limit ?? 4)).catch(
			(error) => {
				console.error(error);
				process.exitCode = 1;
			},
		);
		return;
	}
	const flags = process.argv.slice(3);
	if (
		!outDir ||
		(flags.length > 0 && (flags.length !== 1 || flags[0] !== "--skip-build"))
	) {
		console.error(
			"usage: node scripts/release/stage-sdk-artifacts.mts <out-dir> [--skip-build]",
		);
		process.exit(2);
	}
	stageSdkArtifactsDir(outDir, { skipBuild: flags[0] === "--skip-build" });
}

if (import.meta.url === `file://${process.argv[1]}`) {
	main();
}
