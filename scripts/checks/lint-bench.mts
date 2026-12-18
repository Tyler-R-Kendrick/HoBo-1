#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import {
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
	"..",
);
const runs = Number(process.env.HOBO_LINT_BENCH_RUNS ?? 3);
const cacheDir = mkdtempSync(path.join(tmpdir(), "hobo-lint-bench-"));
const env = { ...process.env, NODE_OPTIONS: "", HOBO_LINT_CACHE_DIR: cacheDir };
const lint =
	"NODE_COMPILE_CACHE=node_modules/.cache/node-compile-cache node --experimental-strip-types --no-warnings scripts/checks/lint.mts";
const probe = "packages/internal/core/patterns/src/yard-merge.ts";
const original = readFileSync(path.join(root, probe), "utf8");

interface Sample {
	readonly wallMs: number;
	readonly cpuMs: number;
	readonly status: number | null;
}

interface Metric {
	readonly wallMs: number;
	readonly cpuMs: number;
	readonly statuses: readonly (number | null)[];
}

const CHILD_TIMES = /(\d+)m([\d.]+)s\s+(\d+)m([\d.]+)s\s*$/u;

function timed(command: string): Sample {
	const started = process.hrtime.bigint();
	const result = spawnSync(
		"bash",
		["-c", `${command} >/dev/null 2>&1; s=$?; times; exit $s`],
		{ cwd: root, env, encoding: "utf8" },
	);
	const wallMs = Number(process.hrtime.bigint() - started) / 1e6;
	const child = CHILD_TIMES.exec(result.stdout.trim());
	const cpuMs = child
		? (Number(child[1]) * 60 +
				Number(child[2]) +
				Number(child[3]) * 60 +
				Number(child[4])) *
			1000
		: Number.NaN;
	return { wallMs, cpuMs, status: result.status };
}

function median(values: readonly number[]): number {
	const sorted = [...values].sort((a, b) => a - b);
	return Math.round(sorted[Math.floor(sorted.length / 2)] ?? Number.NaN);
}

function measure(command: string, prepare?: () => void): Metric {
	const samples: Sample[] = [];
	for (let run = 0; run < runs; run++) {
		prepare?.();
		samples.push(timed(command));
	}
	return {
		wallMs: median(samples.map((sample) => sample.wallMs)),
		cpuMs: median(samples.map((sample) => sample.cpuMs)),
		statuses: samples.map((sample) => sample.status),
	};
}

const clear = () => rmSync(cacheDir, { recursive: true, force: true });
const touch = () =>
	writeFileSync(
		path.join(root, probe),
		`${original}\nexport const lintBenchProbe = ${Date.now()};\n`,
	);
const restore = () => {
	execFileSync("git", ["reset", "-q", "--", probe], { cwd: root });
	writeFileSync(path.join(root, probe), original);
};

function cacheBytes(): number {
	return readdirSync(cacheDir).reduce(
		(total, file) => total + statSync(path.join(cacheDir, file)).size,
		0,
	);
}

function packageLintScript(): string {
	const manifest = JSON.parse(
		readFileSync(
			path.join(root, path.dirname(path.dirname(probe)), "package.json"),
			"utf8",
		),
	) as { scripts?: { lint?: string } };
	const script = manifest.scripts?.lint;
	if (script === undefined) throw new Error(`no lint script beside ${probe}`);
	return script;
}

function packageLintScripts(): number {
	const manifests = execFileSync("git", ["ls-files", "*package.json"], {
		cwd: root,
		encoding: "utf8",
	})
		.split("\n")
		.filter((file) => file !== "" && !file.includes("node_modules"));
	return manifests.filter((file) =>
		readFileSync(path.join(root, file), "utf8").includes('"lint":'),
	).length;
}

try {
	const cold = measure(`HOBO_LINT_SEED=0 ${lint}`, clear);
	const seededCold = measure(lint, clear);
	timed(lint);
	const warm = measure(lint);
	const oneEdit = measure(lint, touch);
	const precommit = measure(`${lint} --staged`, () => {
		touch();
		execFileSync("git", ["add", probe], { cwd: root });
	});
	restore();
	timed(lint);
	const packageLint = measure(
		`cd ${path.dirname(path.dirname(probe))} && ${packageLintScript()}`,
	);
	const metrics = { cold, seededCold, warm, oneEdit, precommit, packageLint };
	console.log(
		JSON.stringify(
			{
				...metrics,
				cacheBytes: cacheBytes(),
				packageLintScripts: packageLintScripts(),
			},
			null,
			2,
		),
	);
	const failed = Object.entries(metrics)
		.filter(([, metric]) => metric.statuses.some((status) => status !== 0))
		.map(([name]) => name);
	if (failed.length > 0) {
		console.error(`lint:bench: ${failed.join(", ")} exited non-zero`);
		process.exitCode = 1;
	}
} finally {
	restore();
	clear();
}
