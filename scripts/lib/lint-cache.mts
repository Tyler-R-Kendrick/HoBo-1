import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { availableParallelism } from "node:os";
import path from "node:path";

export interface LintEngine {
	readonly name: string;
	readonly fingerprintFiles: readonly string[];
	readonly selects: (file: string) => boolean;
	readonly crossFile: boolean;
	readonly shards: number;
	readonly batchSize?: number;
	readonly command: (files: readonly string[]) => readonly string[];
	readonly findingsByFile: (output: string) => ReadonlyMap<string, string>;
	readonly completed: (status: number, output: string) => boolean;
}

export interface EngineRun {
	readonly engine: string;
	readonly selected: number;
	readonly linted: number;
	readonly flagged: readonly string[];
	readonly failed: boolean;
	readonly unexplained: string;
	readonly output: string;
}

const TRACKED_REGULAR_FILE = /^(?:100644|100755) ([0-9a-f]+) \d\t(.+)$/u;

function git(
	root: string,
	args: readonly string[],
	input?: string,
): Promise<string> {
	return new Promise((resolve, reject) => {
		const child = spawn("git", args, {
			cwd: root,
			stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
		});
		const out: Buffer[] = [];
		const err: Buffer[] = [];
		child.stdout?.on("data", (chunk: Buffer) => out.push(chunk));
		child.stderr?.on("data", (chunk: Buffer) => err.push(chunk));
		child.stdin?.on("error", (error) => err.push(Buffer.from(error.message)));
		child.on("error", reject);
		child.on("close", (status) => {
			if (status === 0) resolve(Buffer.concat(out).toString("utf8"));
			else
				reject(
					new Error(
						`git ${args.join(" ")} failed: ${Buffer.concat(err).toString("utf8").trim()}`,
					),
				);
		});
		child.stdin?.end(input);
	});
}

export interface WorkingTreeSnapshot {
	readonly ids: Map<string, string>;
	readonly staged: string;
}

export async function workingTreeSnapshot(
	root: string,
	paths?: readonly string[],
): Promise<WorkingTreeSnapshot> {
	const pathspec = paths && paths.length > 0 ? ["--", ...paths] : [];
	const [staged, status] = await Promise.all([
		git(root, ["ls-files", "-s", "-z", ...pathspec]),
		git(root, [
			"-c",
			"core.untrackedCache=true",
			"status",
			"--porcelain=v1",
			"-z",
			"--untracked-files=normal",
			"--no-renames",
			"--ignore-submodules=all",
			...pathspec,
		]),
	]);
	const ids = new Map<string, string>();
	for (const entry of staged.split("\0")) {
		const match = TRACKED_REGULAR_FILE.exec(entry);
		if (match?.[1] !== undefined && match[2] !== undefined) {
			ids.set(match[2], match[1]);
		}
	}
	const rehash: string[] = [];
	const untrackedDirs: string[] = [];
	for (const entry of status.split("\0")) {
		if (entry.length < 4) continue;
		const index = entry[0];
		const tree = entry[1];
		const file = entry.slice(3);
		if (index === "?" && file.endsWith("/")) {
			untrackedDirs.push(file);
		} else if (index === "D" || tree === "D") {
			ids.delete(file);
		} else if (tree !== " ") {
			ids.delete(file);
			rehash.push(file);
		}
	}
	if (untrackedDirs.length > 0) {
		const listed = await git(root, [
			"ls-files",
			"-o",
			"--exclude-standard",
			"-z",
			"--",
			...untrackedDirs,
		]);
		rehash.push(...listed.split("\0").filter(Boolean));
	}
	const present = rehash.filter((file) => {
		try {
			return statSync(path.join(root, file)).isFile();
		} catch {
			return false;
		}
	});
	if (present.length > 0) {
		const hashes = (
			await git(
				root,
				["hash-object", "--stdin-paths"],
				`${present.join("\n")}\n`,
			)
		)
			.trim()
			.split("\n");
		present.forEach((file, position) => {
			const hash = hashes[position];
			if (hash !== undefined) ids.set(file, hash);
		});
	}
	return { ids, staged };
}

export async function workingTreeContentIds(
	root: string,
	paths?: readonly string[],
): Promise<Map<string, string>> {
	return (await workingTreeSnapshot(root, paths)).ids;
}

export function engineFingerprint(root: string, engine: LintEngine): string {
	const hash = createHash("sha256").update(`${engine.name}\0`);
	for (const file of [...engine.fingerprintFiles].sort()) {
		hash.update(`${file}\0`);
		const absolute = path.join(root, file);
		hash.update(existsSync(absolute) ? readFileSync(absolute) : "<absent>");
		hash.update("\0");
	}
	return hash.digest("hex");
}

function cachePath(cacheDir: string, engine: LintEngine): string {
	return path.join(cacheDir, `${engine.name}.cache`);
}

function readCache(
	cacheDir: string,
	engine: LintEngine,
	fingerprint: string,
): Map<string, string> {
	const entries = new Map<string, string>();
	const file = cachePath(cacheDir, engine);
	if (!existsSync(file)) return entries;
	const lines = readFileSync(file, "utf8").split("\n");
	if (lines[0] !== fingerprint) return entries;
	for (const line of lines.slice(1)) {
		const [name, id, findings] = line.split("\t");
		if (name === undefined || id === undefined) continue;
		entries.set(
			`${name}\t${id}`,
			findings ? Buffer.from(findings, "base64").toString("utf8") : "",
		);
	}
	return entries;
}

export function cacheMatches(
	cacheDir: string,
	engine: LintEngine,
	fingerprint: string,
): boolean {
	const file = cachePath(cacheDir, engine);
	if (!existsSync(file)) return false;
	const text = readFileSync(file, "utf8");
	const end = text.indexOf("\n");
	return (end === -1 ? text : text.slice(0, end)) === fingerprint;
}

export function seedCache(
	cacheDir: string,
	engine: LintEngine,
	fingerprint: string,
	seed: string,
): boolean {
	const end = seed.indexOf("\n");
	if ((end === -1 ? seed : seed.slice(0, end)) !== fingerprint) return false;
	mkdirSync(cacheDir, { recursive: true });
	const file = cachePath(cacheDir, engine);
	const temporary = `${file}.${process.pid}.tmp`;
	writeFileSync(temporary, seed);
	renameSync(temporary, file);
	return true;
}

function writeCache(
	cacheDir: string,
	engine: LintEngine,
	fingerprint: string,
	entries: ReadonlyMap<string, string>,
): void {
	mkdirSync(cacheDir, { recursive: true });
	const file = cachePath(cacheDir, engine);
	const temporary = `${file}.${process.pid}.tmp`;
	const lines = [fingerprint];
	for (const [key, findings] of entries) {
		lines.push(
			findings ? `${key}\t${Buffer.from(findings).toString("base64")}` : key,
		);
	}
	writeFileSync(temporary, lines.join("\n"));
	renameSync(temporary, file);
}

function shard<T>(items: readonly T[], count: number): T[][] {
	const buckets: T[][] = Array.from({ length: count }, () => []);
	for (const [index, item] of items.entries())
		buckets[index % count]?.push(item);
	return buckets.filter((bucket) => bucket.length > 0);
}

interface Spawned {
	readonly status: number;
	readonly output: string;
}

function run(root: string, argv: readonly string[]): Promise<Spawned> {
	const [command, ...args] = argv;
	if (command === undefined) return Promise.resolve({ status: 2, output: "" });
	return new Promise((resolve) => {
		const child = spawn(command, args, {
			cwd: root,
			env: { ...process.env, NODE_OPTIONS: "" },
			stdio: ["ignore", "pipe", "pipe"],
		});
		const chunks: Buffer[] = [];
		child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
		child.stderr.on("data", (chunk: Buffer) => chunks.push(chunk));
		child.on("error", (error) =>
			resolve({
				status: 2,
				output: `could not start ${command}: ${error.message}`,
			}),
		);
		child.on("close", (status) =>
			resolve({
				status: status ?? 2,
				output: Buffer.concat(chunks).toString("utf8"),
			}),
		);
	});
}

const MAX_FILES_PER_INVOCATION = 2000;
const RETAINED_PER_SELECTED = 3;
const RETAINED_MINIMUM = 1000;

export function defaultLintCacheDir(root: string): string {
	const dotGit = path.join(root, ".git");
	let gitDir: string | undefined;
	try {
		if (statSync(dotGit).isDirectory()) {
			gitDir = dotGit;
		} else {
			const pointer = /^gitdir:\s*(.+)$/mu.exec(readFileSync(dotGit, "utf8"));
			if (pointer?.[1] !== undefined) {
				const worktreeDir = path.resolve(root, pointer[1].trim());
				const common = path.join(worktreeDir, "commondir");
				gitDir = existsSync(common)
					? path.resolve(worktreeDir, readFileSync(common, "utf8").trim())
					: worktreeDir;
			}
		}
	} catch {
		gitDir = undefined;
	}
	return gitDir === undefined
		? path.join(root, "node_modules", ".cache", "hobo-lint")
		: path.join(gitDir, "hobo-lint");
}

export interface EngineInputs {
	readonly root: string;
	readonly candidates: readonly string[];
	readonly contentIds: ReadonlyMap<string, string>;
	readonly cacheDir: string | undefined;
	readonly prune: boolean;
}

export async function runEngine(
	engine: LintEngine,
	inputs: EngineInputs,
): Promise<EngineRun> {
	const { root, cacheDir } = inputs;
	const selected = inputs.candidates.filter(engine.selects);
	const useCache = cacheDir !== undefined;
	const fingerprint = useCache ? engineFingerprint(root, engine) : "";
	const keyOf = (file: string) => {
		const id = inputs.contentIds.get(file);
		return id === undefined ? undefined : `${file}\t${id}`;
	};
	const selection = useCache
		? selectionDigest(fingerprint, selected, keyOf)
		: "";
	const replayed = useCache
		? readVerdict(cacheDir, engine, selection)
		: undefined;
	if (replayed !== undefined) return replayed;
	const cached = useCache
		? readCache(cacheDir, engine, fingerprint)
		: new Map<string, string>();
	const misses = selected.filter((file) => {
		const key = keyOf(file);
		return key === undefined || !cached.has(key);
	});

	const shardCount = Math.max(
		engine.shards,
		Math.ceil(misses.length / MAX_FILES_PER_INVOCATION),
	);
	const results = (
		await Promise.all(
			shard(misses, Math.max(1, Math.min(shardCount, misses.length))).map(
				async (group) => {
					const size = engine.batchSize ?? group.length;
					const batches = [];
					for (let start = 0; start < group.length; start += size) {
						const files = group.slice(start, start + size);
						batches.push({
							files,
							result: await run(root, engine.command(files)),
						});
					}
					return batches;
				},
			),
		)
	).flat();
	const fresh = new Map<string, string>();
	const trusted = new Set<string>();
	let unexplained = "";
	for (const { files, result } of results) {
		const findings = engine.findingsByFile(result.output);
		for (const [file, text] of findings) fresh.set(file, text);
		if (engine.completed(result.status, result.output)) {
			for (const file of files) trusted.add(file);
		} else {
			unexplained += result.output || `exit status ${result.status}\n`;
		}
	}

	const findings = new Map<string, string>();
	const next = new Map<string, string>();
	for (const file of selected) {
		const key = keyOf(file);
		const text =
			fresh.get(file) ??
			(key === undefined || trusted.has(file) ? "" : cached.get(key)) ??
			"";
		if (text) findings.set(file, text);
		if (key !== undefined && (trusted.has(file) || cached.has(key))) {
			next.set(key, text);
		}
	}
	const limit = inputs.prune
		? Math.max(RETAINED_PER_SELECTED * selected.length, RETAINED_MINIMUM)
		: Number.POSITIVE_INFINITY;
	for (const [key, text] of cached) {
		if (next.size >= limit) break;
		if (!next.has(key)) next.set(key, text);
	}
	if (useCache && (misses.length > 0 || next.size !== cached.size)) {
		writeCache(cacheDir, engine, fingerprint, next);
	}

	const result: EngineRun = {
		engine: engine.name,
		selected: selected.length,
		linted: misses.length,
		flagged: [...findings.keys()],
		failed: unexplained !== "" || findings.size > 0,
		unexplained,
		output: unexplained + [...findings.values()].join(""),
	};
	if (useCache && unexplained === "") {
		writeVerdict(cacheDir, engine, selection, result);
	}
	return result;
}

function selectionDigest(
	fingerprint: string,
	selected: readonly string[],
	keyOf: (file: string) => string | undefined,
): string {
	const hash = createHash("sha256").update(`${fingerprint}\0`);
	for (const file of selected) hash.update(`${keyOf(file) ?? file}\0`);
	return hash.digest("hex");
}

function verdictPath(cacheDir: string, engine: LintEngine): string {
	return path.join(cacheDir, `${engine.name}.verdict`);
}

function readVerdict(
	cacheDir: string,
	engine: LintEngine,
	selection: string,
): EngineRun | undefined {
	const file = verdictPath(cacheDir, engine);
	if (!existsSync(file)) return undefined;
	const text = readFileSync(file, "utf8");
	const [digest, count, flagged, ...output] = text.split("\n");
	if (digest !== selection || count === undefined || flagged === undefined) {
		return undefined;
	}
	const files = flagged.split("\t").filter(Boolean);
	return {
		engine: engine.name,
		selected: Number(count),
		linted: 0,
		flagged: files,
		failed: files.length > 0,
		unexplained: "",
		output: output.join("\n"),
	};
}

function writeVerdict(
	cacheDir: string,
	engine: LintEngine,
	selection: string,
	result: EngineRun,
): void {
	mkdirSync(cacheDir, { recursive: true });
	const file = verdictPath(cacheDir, engine);
	const temporary = `${file}.${process.pid}.tmp`;
	writeFileSync(
		temporary,
		[
			selection,
			String(result.selected),
			result.flagged.join("\t"),
			result.output,
		].join("\n"),
	);
	renameSync(temporary, file);
}

export function defaultShards(): number {
	return Math.max(1, availableParallelism());
}
