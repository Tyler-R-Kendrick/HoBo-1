#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { reachRemedy } from "../lib/base-ref.ts";
import { GIT_OUTPUT_MAX_BUFFER } from "../lib/git-output.ts";
import {
	type EngineRun,
	runEngine,
	workingTreeContentIds,
} from "../lib/lint-cache.mts";
import { ENGINES } from "../lib/lint-engines.mts";

const root = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
	"..",
);

function changedFiles(staged: boolean, base: string): string[] {
	const diff = [
		"diff",
		"--name-status",
		"--find-renames",
		"-l0",
		"--diff-filter=ACMR",
		"-z",
	];
	const mergeBase = staged
		? undefined
		: spawnSync("git", ["merge-base", base, "HEAD"], {
				cwd: root,
				encoding: "utf8",
			}).stdout.trim() || base;
	const result = spawnSync(
		"git",
		staged ? [...diff, "--cached"] : [...diff, mergeBase ?? base, "HEAD"],
		{ cwd: root, encoding: "utf8", maxBuffer: GIT_OUTPUT_MAX_BUFFER },
	);
	if (result.error || result.status !== 0) {
		console.error(
			staged
				? "fail  lint — git could not list the staged files, so nothing was linted."
				: `fail  lint — git could not diff against ${base}, so nothing was linted. ${reachRemedy(base)}`,
		);
		process.exit(2);
	}
	const fields = result.stdout.split("\0").filter(Boolean);
	const files: string[] = [];
	for (let index = 0; index < fields.length; ) {
		const status = fields[index] ?? "";
		const width = status.startsWith("R") || status.startsWith("C") ? 2 : 1;
		const file = fields[index + width];
		if (file !== undefined && status !== "R100") files.push(file);
		index += width + 1;
	}
	return files.filter((file) => existsSync(path.join(root, file)));
}

const args = process.argv.slice(2);
const flag = (name: string) =>
	args.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
const engineNames = (flag("engine") ?? "slop,biome,format")
	.split(",")
	.filter(Boolean);
const unknown = engineNames.filter((name) => !ENGINES.has(name));
if (unknown.length > 0) {
	console.error(
		`fail  lint — unknown engine(s): ${unknown.join(", ")}. Known: ${[...ENGINES.keys()].join(", ")}.`,
	);
	process.exit(2);
}
const staged = args.includes("--staged");
const base = flag("base");
const cacheDir = args.includes("--no-cache")
	? undefined
	: (process.env.HOBO_LINT_CACHE_DIR ??
		path.join(root, "node_modules", ".cache", "hobo-lint"));

const full = !staged && base === undefined;
const contentIds = await workingTreeContentIds(root);
const candidates = full
	? [...contentIds.keys()].sort()
	: changedFiles(staged, base ?? "origin/main");

const started = performance.now();
const runs: EngineRun[] = await Promise.all(
	engineNames.map((name) => {
		const create = ENGINES.get(name);
		if (create === undefined) throw new Error(`unknown engine ${name}`);
		const engine = create(root);
		const configChanged =
			!full &&
			engine.fingerprintFiles.some((file) => candidates.includes(file));
		return runEngine(engine, {
			root,
			candidates: configChanged ? [...contentIds.keys()].sort() : candidates,
			contentIds,
			cacheDir,
			prune: full,
		});
	}),
);
const elapsed = Math.round(performance.now() - started);

let failed = false;
for (const result of runs) {
	if (result.output) process.stderr.write(result.output);
	const summary = `${result.selected} file(s), ${result.linted} linted, ${result.selected - result.linted} cached`;
	if (result.failed) {
		failed = true;
		console.error(
			`fail  lint:${result.engine} — ${result.flagged.length} file(s) with findings (${summary}).`,
		);
	} else {
		console.log(`ok  lint:${result.engine} — ${summary}.`);
	}
}
console.log(`lint finished in ${elapsed}ms`);
process.exit(failed ? 1 : 0);
