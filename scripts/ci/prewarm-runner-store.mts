#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import {
	appendFileSync,
	copyFileSync,
	cpSync,
	existsSync,
	globSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { withFleetPnpmStore } from "./pnpm-install.mts";

export function sharedPnpmStore(
	env: NodeJS.ProcessEnv,
	storeWritable?: (path: string) => boolean,
): string | undefined {
	if (env.HOBO_CI_PNPM_STORE_MOUNTED === "1")
		return env.npm_config_store_dir?.trim() || undefined;
	return withFleetPnpmStore(
		{ ...env, npm_config_store_dir: undefined },
		storeWritable,
	).npm_config_store_dir;
}

export type StoreFetch = (
	args: readonly string[],
	cwd: string,
	env: NodeJS.ProcessEnv,
) => number;

const pnpmFetch: StoreFetch = (args, cwd, env) =>
	spawnSync("pnpm", [...args], { cwd, env, stdio: "inherit" }).status ?? 1;

export type PrewarmOptions = Readonly<{
	env?: NodeJS.ProcessEnv;
	lockfile?: string;
	storeWritable?: (path: string) => boolean;
	fetch?: StoreFetch;
	log?: (line: string) => void;
}>;

export function compactPnpmStore(source: string, destination: string): number {
	const files = new Set<string>();
	let packages = 0;
	for (const index of globSync("v10/index/*/*.json", { cwd: source })) {
		const entry: {
			files: Record<string, { size: number; integrity: string; mode: number }>;
		} = JSON.parse(readFileSync(join(source, index), "utf8"));
		const contents = Object.values(entry.files);
		if (contents.reduce((sum, file) => sum + file.size, 0) > 1024 * 1024)
			continue;
		const blobs = contents.map(({ integrity, mode }) => {
			if (!integrity.startsWith("sha512-")) return "";
			const hash = Buffer.from(integrity.slice(7), "base64").toString("hex");
			if (hash.length !== 128) return "";
			return join(
				"v10/files",
				hash.slice(0, 2),
				hash.slice(2) + (mode & 0o111 ? "-exec" : ""),
			);
		});
		if (
			!blobs.length ||
			blobs.some((path) => !path || !existsSync(join(source, path)))
		)
			continue;
		for (const path of blobs) files.add(path);
		files.add(index);
		packages++;
	}
	for (const path of files) {
		const target = join(destination, path);
		mkdirSync(dirname(target), { recursive: true });
		copyFileSync(join(source, path), target);
	}
	return packages;
}

export function prewarmRunnerStore(options: PrewarmOptions = {}): number {
	const env = options.env ?? process.env;
	const log = options.log ?? ((line: string) => console.log(line));
	const restored =
		env.RUNNER_TEMP &&
		env.npm_config_store_dir === join(env.RUNNER_TEMP, "hobo-pnpm");
	const shared = restored
		? env.npm_config_store_dir
		: sharedPnpmStore(env, options.storeWritable);
	const compact =
		!shared &&
		env.GITHUB_REF === "refs/heads/main" &&
		env.RUNNER_TEMP &&
		env.GITHUB_OUTPUT;
	if (!shared && !compact) {
		log(
			"runner-store-prewarm: this runner has no shared pnpm store; nothing to prewarm",
		);
		return 0;
	}
	const workdir = mkdtempSync(join(tmpdir(), "hobo-store-prewarm-"));
	try {
		const lockfile = options.lockfile ?? "pnpm-lock.yaml";
		copyFileSync(lockfile, join(workdir, "pnpm-lock.yaml"));
		const patches = join(dirname(lockfile), "patches");
		if (existsSync(patches))
			cpSync(patches, join(workdir, "patches"), { recursive: true });
		const store = shared ?? join(workdir, "store");
		log(`runner-store-prewarm: fetching the lockfile into ${store}`);
		const status = (options.fetch ?? pnpmFetch)(
			["fetch", "--frozen-lockfile", "--ignore-scripts", "--store-dir", store],
			workdir,
			env,
		);
		if (status === 0 && compact && env.RUNNER_TEMP && env.GITHUB_OUTPUT) {
			const count = compactPnpmStore(store, join(env.RUNNER_TEMP, "hobo-pnpm"));
			if (!count) throw new Error("Empty pnpm v10 cache seed");
			log(`runner-store-prewarm: staged ${count} complete packages`);
			appendFileSync(env.GITHUB_OUTPUT, "compact=true\n");
		}
		return status;
	} finally {
		rmSync(workdir, { recursive: true, force: true });
	}
}

const invokedPath = process.argv[1];
if (
	invokedPath &&
	import.meta.url === pathToFileURL(resolve(invokedPath)).href
) {
	try {
		process.exitCode = prewarmRunnerStore();
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	}
}
