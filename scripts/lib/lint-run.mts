import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { reachRemedy } from "./base-ref.ts";
import { GIT_OUTPUT_MAX_BUFFER } from "./git-output.ts";
import {
	defaultLintCacheDir,
	type EngineRun,
	runEngine,
	workingTreeContentIds,
} from "./lint-cache.mts";
import { ENGINES } from "./lint-engines.mts";
import {
	type DependencyIndex,
	dependencyIndex,
	dependents,
} from "./lint-graph.mts";
import { seedLintCache } from "./lint-seed.mts";

const root = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
	"..",
);

interface ChangedFiles {
	readonly present: string[];
	readonly gone: string[];
}

function changedFiles(staged: boolean, base: string): ChangedFiles {
	const diff = [
		"diff",
		"--name-status",
		"--find-renames",
		"-l0",
		"--diff-filter=ACMRD",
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
		if (status.startsWith("R")) {
			const source = fields[index + 1];
			if (source !== undefined) files.push(source);
		}
		if (file !== undefined && status !== "R100") files.push(file);
		index += width + 1;
	}
	return {
		present: files.filter((file) => existsSync(path.join(root, file))),
		gone: files.filter((file) => !existsSync(path.join(root, file))),
	};
}

const args = process.argv.slice(2);
const flag = (name: string) =>
	args.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
const engineNames = (flag("engine") ?? "slop,biome").split(",").filter(Boolean);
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
	: (process.env.HOBO_LINT_CACHE_DIR ?? defaultLintCacheDir(root));

const scope = args.includes("--here")
	? path.relative(root, process.cwd()).split(path.sep).join("/")
	: "";
const inScope = (file: string) => scope === "" || file.startsWith(`${scope}/`);
const full = !staged && base === undefined;
const contentIds = await workingTreeContentIds(root);
const everyFile = [...contentIds.keys()].filter(inScope).sort();
const changed = full
	? { present: everyFile, gone: [] }
	: changedFiles(staged, base ?? "origin/main");
const touched = [...changed.present, ...changed.gone];
const candidates = changed.present.filter(inScope);
const forceCrossFile = args.includes("--cross-file");
let index: DependencyIndex | undefined;
const crossFileInputs = () => {
	index ??= dependencyIndex(root, contentIds, cacheDir);
	return index;
};

const started = performance.now();
const engines = engineNames.map((name) => {
	const create = ENGINES.get(name);
	if (create === undefined) throw new Error(`unknown engine ${name}`);
	const created = create(root, [...contentIds.keys()]);
	return forceCrossFile ? { ...created, crossFile: true } : created;
});
const seeded =
	cacheDir === undefined || process.env.HOBO_LINT_SEED === "0"
		? []
		: seedLintCache(root, cacheDir, engines);
const runs: EngineRun[] = await Promise.all(
	engines.map((engine) => {
		const configChanged =
			!full && engine.fingerprintFiles.some((file) => touched.includes(file));
		const crossFile = engine.crossFile ? crossFileInputs() : undefined;
		const affected =
			crossFile === undefined || full || configChanged
				? candidates
				: [...dependents(crossFile.graph(), touched)]
						.filter((file) => contentIds.has(file) && inScope(file))
						.sort();
		return runEngine(engine, {
			root,
			candidates: configChanged ? everyFile : affected,
			contentIds: crossFile === undefined ? contentIds : crossFile.keys,
			cacheDir,
			prune: full && scope === "",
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
if (seeded.length > 0)
	console.log(
		`seeded lint:${seeded.join(", lint:")} from the main branch's cache`,
	);
console.log(`lint finished in ${elapsed}ms`);
process.exit(failed ? 1 : 0);
