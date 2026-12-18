import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	loadSpecsManifest,
	runSpecEntry,
	type TlaSpecEntry,
} from "../lib/tla-model-runner.mts";

interface ShardSpec {
	readonly index: number;
	readonly count: number;
}

interface SuiteCliOptions {
	readonly list: boolean;
	readonly specId: string | undefined;
	readonly filter: string | undefined;
	readonly concurrency: number;
	readonly shard: ShardSpec | undefined;
}

function parseShardSpec(raw: string): ShardSpec {
	const match = /^(0|[1-9][0-9]*)\/([1-9][0-9]*)$/u.exec(raw);
	if (!match) {
		throw new Error(`Invalid --shard value: ${raw}`);
	}
	const index = Number.parseInt(match[1] ?? "", 10);
	const count = Number.parseInt(match[2] ?? "", 10);
	if (index >= count) {
		throw new Error(`Shard index must be less than count: ${raw}`);
	}
	return { index, count };
}

function parsePositiveInt(raw: string, flag: string): number {
	const parsed = Number.parseInt(raw, 10);
	if (!Number.isSafeInteger(parsed) || parsed < 1) {
		throw new Error(`Invalid ${flag} value: ${raw}`);
	}
	return parsed;
}

function parseCliArgs(argv: readonly string[]): SuiteCliOptions {
	let list = false;
	let specId: string | undefined;
	let filter: string | undefined;
	let concurrency = 1;
	let shard: ShardSpec | undefined;
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index] ?? "";
		if (arg === "--list") {
			list = true;
			continue;
		}
		if (arg === "--spec") {
			const next = argv[index + 1];
			if (!next) throw new Error("--spec requires an id argument");
			specId = next;
			index++;
			continue;
		}
		if (arg.startsWith("--spec=")) {
			specId = arg.slice("--spec=".length);
			if (!specId) throw new Error("--spec requires an id argument");
			continue;
		}
		if (arg === "--filter") {
			const next = argv[index + 1];
			if (!next) throw new Error("--filter requires a substring argument");
			filter = next;
			index++;
			continue;
		}
		if (arg.startsWith("--filter=")) {
			filter = arg.slice("--filter=".length);
			if (!filter) throw new Error("--filter requires a substring argument");
			continue;
		}
		if (arg === "--concurrency" || arg === "--jobs") {
			const next = argv[index + 1];
			if (!next) throw new Error(`${arg} requires a positive integer`);
			concurrency = parsePositiveInt(next, arg);
			index++;
			continue;
		}
		if (arg.startsWith("--concurrency=")) {
			concurrency = parsePositiveInt(
				arg.slice("--concurrency=".length),
				"--concurrency",
			);
			continue;
		}
		if (arg.startsWith("--jobs=")) {
			concurrency = parsePositiveInt(arg.slice("--jobs=".length), "--jobs");
			continue;
		}
		if (arg === "--shard") {
			if (shard !== undefined) throw new Error("Duplicate --shard option");
			const next = argv[index + 1];
			if (!next) throw new Error("--shard requires an INDEX/TOTAL argument");
			shard = parseShardSpec(next);
			index++;
			continue;
		}
		if (arg.startsWith("--shard=")) {
			if (shard !== undefined) throw new Error("Duplicate --shard option");
			shard = parseShardSpec(arg.slice("--shard=".length));
			continue;
		}
		throw new Error(`Unknown option: ${arg}`);
	}
	return { list, specId, filter, concurrency, shard };
}

function runSpecWorker(
	scriptPath: string,
	repoRoot: string,
	spec: TlaSpecEntry,
): Promise<{
	readonly id: string;
	readonly status: number;
	readonly output: string;
}> {
	return new Promise((resolvePromise) => {
		const workerTmp = mkdtempSync(
			join(tmpdir(), `hobo-tla-worker-${spec.id}-`),
		);
		let settled = false;
		const cleanup = () => {
			if (settled) return;
			settled = true;
			rmSync(workerTmp, { recursive: true, force: true });
		};
		const child = spawn(
			process.execPath,
			["--experimental-strip-types", scriptPath, "--spec", spec.id],
			{
				cwd: repoRoot,
				env: { ...process.env, TMPDIR: workerTmp },
			},
		);
		let output = "";
		child.stdout.on("data", (chunk: Buffer) => {
			output += chunk.toString("utf8");
		});
		child.stderr.on("data", (chunk: Buffer) => {
			output += chunk.toString("utf8");
		});
		child.on("error", (err) => {
			cleanup();
			resolvePromise({
				id: spec.id,
				status: 1,
				output: `${output}\n${err.message}`,
			});
		});
		child.on("close", (code) => {
			cleanup();
			resolvePromise({
				id: spec.id,
				status: code ?? 1,
				output,
			});
		});
	});
}

async function runParallel(
	scriptPath: string,
	repoRoot: string,
	specs: readonly TlaSpecEntry[],
	concurrency: number,
): Promise<void> {
	const results = Array.from<
		| {
				readonly id: string;
				readonly status: number;
				readonly output: string;
		  }
		| undefined
	>({ length: specs.length });
	let nextIndex = 0;

	async function worker(): Promise<void> {
		while (nextIndex < specs.length) {
			const current = nextIndex;
			nextIndex++;
			const spec = specs[current];
			if (!spec) return;
			results[current] = await runSpecWorker(scriptPath, repoRoot, spec);
		}
	}

	const workerCount = Math.min(concurrency, specs.length);
	await Promise.all(Array.from({ length: workerCount }, () => worker()));

	const failures: string[] = [];
	for (const result of results) {
		if (!result) continue;
		if (result.output.length > 0) {
			process.stdout.write(result.output);
			if (!result.output.endsWith("\n")) process.stdout.write("\n");
		}
		if (result.status !== 0) {
			failures.push(result.id);
		}
	}
	if (failures.length > 0) {
		throw new Error(`Failed TLA+ specs: ${failures.join(", ")}`);
	}
}

async function main(): Promise<void> {
	const scriptPath = fileURLToPath(import.meta.url);
	const repoRoot = join(dirname(scriptPath), "..", "..");
	const options = parseCliArgs(process.argv.slice(2));
	const manifest = loadSpecsManifest(repoRoot);

	if (options.specId !== undefined && options.shard !== undefined) {
		throw new Error("--spec cannot be combined with --shard");
	}

	const filtered = options.filter
		? manifest.specs.filter(
				(entry) =>
					entry.id.includes(options.filter ?? "") ||
					entry.module.includes(options.filter ?? "") ||
					entry.tla.includes(options.filter ?? ""),
			)
		: manifest.specs;

	const shard = options.shard;
	const selected = shard
		? filtered.filter((_, index) => index % shard.count === shard.index)
		: filtered;

	if (options.list) {
		for (const spec of selected) {
			process.stdout.write(`${spec.id}\n`);
		}
		return;
	}

	if (options.specId !== undefined) {
		const spec = manifest.specs.find((entry) => entry.id === options.specId);
		if (!spec) {
			throw new Error(`Unknown TLA+ spec id: ${options.specId}`);
		}
		runSpecEntry(repoRoot, spec);
		return;
	}

	if (options.concurrency === 1 || selected.length <= 1) {
		for (const spec of selected) {
			runSpecEntry(repoRoot, spec);
		}
		return;
	}

	await runParallel(scriptPath, repoRoot, selected, options.concurrency);
}

main().catch((err) => {
	process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
	process.exit(1);
});
