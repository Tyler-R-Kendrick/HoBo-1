import { type SpawnSyncReturns, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface ModelChecker {
	readonly command: string;
	readonly prefix: readonly string[];
	readonly dropped: ReadonlySet<string>;
	readonly droppedWithValue: ReadonlySet<string>;
}

export interface ModelCheckOptions {
	readonly cwd: string;
	readonly timeoutMs?: number;
	readonly maxBuffer?: number;
	readonly checkers?: readonly ModelChecker[];
	readonly reference?: ModelChecker;
	readonly mode?: string;
}

export interface ModelCheckResult {
	readonly status: number | null;
	readonly signal: NodeJS.Signals | null;
	readonly stdout: string;
	readonly stderr: string;
	readonly error?: Error | undefined;
	readonly checker: string;
}

const DEFAULT_MAX_BUFFER = 64 * 1024 * 1024;
export const DECLINED = "tla-next: not native yet";

const packages = createRequire(import.meta.url);

function packageCli(name: string): string {
	return join(dirname(packages.resolve(`${name}/package.json`)), "dist/cli.js");
}

export function defaultCheckers(): readonly ModelChecker[] {
	return [
		{
			command: process.execPath,
			prefix: [packageCli("tla-next")],
			dropped: new Set(),
			droppedWithValue: new Set(),
		},
		{
			command: process.execPath,
			prefix: [packageCli("tla")],
			dropped: new Set(["-cleanup", "-nowarning", "-noGenerateSpecTE"]),
			droppedWithValue: new Set(["-metadir", "-fpmem", "-checkpoint"]),
		},
	];
}

export function tlcChecker(jar: string, javaTmp: string): ModelChecker {
	return {
		command: "java",
		prefix: [
			"-XX:+UseParallelGC",
			"-Xmx512m",
			`-Djava.io.tmpdir=${javaTmp}`,
			"-cp",
			jar,
			"tlc2.TLC",
		],
		dropped: new Set(),
		droppedWithValue: new Set(),
	};
}

export function checkerArgs(
	checker: ModelChecker,
	args: readonly string[],
): string[] {
	const kept: string[] = [];
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index] as string;
		if (checker.droppedWithValue.has(arg)) {
			index += 1;
			continue;
		}
		if (!checker.dropped.has(arg)) kept.push(arg);
	}
	return [...checker.prefix, ...kept];
}

function checkTimeout(timeoutMs: number | undefined): void {
	if (
		timeoutMs !== undefined &&
		(!Number.isSafeInteger(timeoutMs) || timeoutMs < 1)
	)
		throw new RangeError("model checker timeout must be a positive integer");
}

function declined(result: ModelCheckResult): boolean {
	return result.status === 1 && result.stderr.includes(DECLINED);
}

function runOne(
	checker: ModelChecker,
	args: readonly string[],
	options: ModelCheckOptions,
	scratch: string,
): ModelCheckResult {
	const result: SpawnSyncReturns<string> = spawnSync(
		checker.command,
		checkerArgs(checker, args),
		{
			cwd: options.cwd,
			encoding: "utf8",
			env: { ...process.env, TMPDIR: scratch },
			maxBuffer: options.maxBuffer ?? DEFAULT_MAX_BUFFER,
			timeout: options.timeoutMs,
			killSignal: "SIGKILL",
		},
	);
	return {
		status: result.status,
		signal: result.signal,
		stdout: result.stdout ?? "",
		stderr: result.stderr ?? "",
		error: result.error,
		checker: checker.prefix.join(" "),
	};
}

function runChain(
	checkers: readonly ModelChecker[],
	args: readonly string[],
	options: ModelCheckOptions,
): ModelCheckResult {
	const scratch = mkdtempSync(join(tmpdir(), "hobo-model-check-"));
	try {
		let result: ModelCheckResult | undefined;
		for (const checker of checkers) {
			result = runOne(checker, args, options, scratch);
			if (!declined(result)) return result;
		}
		if (!result) throw new Error("no model checker is configured");
		return result;
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

export interface Verdict {
	readonly outcome: string;
	readonly distinct: number | undefined;
}

export function verdict(result: ModelCheckResult): Verdict {
	const output = `${result.stdout}\n${result.stderr}`;
	const counts = [...output.matchAll(/([\d,]+) distinct states found/gu)];
	const last = counts.at(-1)?.[1];
	const distinct =
		last === undefined ? undefined : Number(last.replaceAll(",", ""));
	const invariant = /Invariant (\S+) is violated/u.exec(output);
	if (invariant) return { outcome: `invariant ${invariant[1]}`, distinct };
	if (/Temporal propert(?:y \S+ was|ies were) violated/u.test(output))
		return { outcome: "temporal", distinct };
	const action = /Action property (\S+) is violated/u.exec(output);
	if (action) return { outcome: `action ${action[1]}`, distinct };
	if (/Deadlock reached/u.test(output))
		return { outcome: "deadlock", distinct };
	if (result.status === 0 && output.includes("No error has been found"))
		return { outcome: "pass", distinct };
	return { outcome: `error ${result.status ?? result.signal}`, distinct };
}

export function sameVerdict(left: Verdict, right: Verdict): boolean {
	if (left.outcome !== right.outcome) return false;
	return left.outcome !== "pass" || left.distinct === right.distinct;
}

function tlcJar(): string {
	const jar = process.env.TLA2TOOLS;
	if (!jar) throw new Error("TLA2TOOLS must name the TLC 1.7.4 jar");
	return resolve(jar);
}

export function runModelCheck(
	args: readonly string[],
	options: ModelCheckOptions,
): ModelCheckResult {
	checkTimeout(options.timeoutMs);
	const mode = options.mode ?? process.env.HOBO_MODEL_CHECKER ?? "default";
	const checkers = options.checkers ?? defaultCheckers();
	if (mode === "default") return runChain(checkers, args, options);
	const javaTmp = mkdtempSync(join(tmpdir(), "hobo-tlc-"));
	try {
		const reference = options.reference ?? tlcChecker(tlcJar(), javaTmp);
		const tlc = runChain([reference], args, options);
		if (mode === "tlc") return tlc;
		if (mode !== "differential")
			throw new Error(
				"HOBO_MODEL_CHECKER must be default, tlc or differential",
			);
		const primary = runChain(checkers, args, options);
		const expected = verdict(tlc);
		const actual = verdict(primary);
		if (!sameVerdict(expected, actual))
			throw new Error(
				`model checkers disagree in ${options.cwd} on ${args.join(" ")}: TLC ${JSON.stringify(expected)}, ${primary.checker} ${JSON.stringify(actual)}`,
			);
		return primary;
	} finally {
		rmSync(javaTmp, { recursive: true, force: true });
	}
}

export function runModelCheckAsync(
	args: readonly string[],
	options: ModelCheckOptions,
): Promise<ModelCheckResult> {
	if (
		(options.mode ?? process.env.HOBO_MODEL_CHECKER ?? "default") !== "default"
	)
		return Promise.resolve().then(() => runModelCheck(args, options));
	checkTimeout(options.timeoutMs);
	const checkers = options.checkers ?? defaultCheckers();
	const scratch = mkdtempSync(join(tmpdir(), "hobo-model-check-"));
	const once = (checker: ModelChecker): Promise<ModelCheckResult> =>
		new Promise((done) => {
			const child = spawn(checker.command, checkerArgs(checker, args), {
				cwd: options.cwd,
				env: { ...process.env, TMPDIR: scratch },
				timeout: options.timeoutMs,
				killSignal: "SIGKILL",
			});
			const out: Buffer[] = [];
			const err: Buffer[] = [];
			let failure: Error | undefined;
			child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
			child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
			child.on("error", (error) => {
				failure = error;
			});
			child.on("close", (status, signal) =>
				done({
					status,
					signal,
					stdout: Buffer.concat(out).toString("utf8"),
					stderr: Buffer.concat(err).toString("utf8"),
					error: failure,
					checker: checker.prefix.join(" "),
				}),
			);
		});
	return (async () => {
		try {
			let result: ModelCheckResult | undefined;
			for (const checker of checkers) {
				result = await once(checker);
				if (!declined(result)) return result;
			}
			if (!result) throw new Error("no model checker is configured");
			return result;
		} finally {
			rmSync(scratch, { recursive: true, force: true });
		}
	})();
}

const BOUNDED_TIMEOUT_MS = 60_000;
const BOUNDED_OUTPUT_BYTES = 16 * 1024 * 1024;

export function runBoundedModelCheck(
	args: readonly string[],
	cwd: string,
	options: Pick<ModelCheckOptions, "timeoutMs" | "checkers"> = {},
): ModelCheckResult {
	const timeoutMs = options.timeoutMs ?? BOUNDED_TIMEOUT_MS;
	if (
		!Number.isSafeInteger(timeoutMs) ||
		timeoutMs < 1 ||
		timeoutMs > BOUNDED_TIMEOUT_MS
	)
		throw new RangeError("model checker timeout is outside its bound");
	const bounded = { cwd, timeoutMs, maxBuffer: BOUNDED_OUTPUT_BYTES };
	if (options.checkers === undefined) return runModelCheck(args, bounded);
	return runModelCheck(args, { ...bounded, checkers: options.checkers });
}

export function assertModelCheckExited(result: ModelCheckResult): void {
	if (result.error) throw result.error;
	if (result.status === null || result.signal !== null)
		throw new Error("model checker terminated without a normal exit");
}

if (
	process.argv[1] &&
	resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
	const run = runModelCheck(process.argv.slice(2), { cwd: process.cwd() });
	process.stdout.write(run.stdout);
	process.stderr.write(run.stderr);
	if (run.error) {
		process.stderr.write(`${run.error.message}\n`);
		process.exit(2);
	}
	process.exit(run.status ?? 2);
}

export function createModelCheck(scratch: string, moduleName: string) {
	return function check(
		name: string,
		source: string,
		cfg: string,
		invariant?: string,
	) {
		const path = join(scratch, name);
		writeFileSync(`${path}.tla`, source.replaceAll(moduleName, name));
		writeFileSync(`${path}.cfg`, cfg);
		const result = runBoundedModelCheck(
			[
				"-workers",
				"1",
				"-metadir",
				`${path}-states`,
				"-config",
				`${path}.cfg`,
				`${path}.tla`,
			],
			scratch,
		);
		assertModelCheckExited(result);
		const output = `${result.stdout}\n${result.stderr}`;
		if (invariant === undefined) {
			if (result.status !== 0 || !output.includes("No error has been found"))
				throw new Error(`${name} failed:\n${output}`);
			process.stdout.write(
				`${name}: ${output.match(/\d+ states generated, \d+ distinct states found/u)?.[0] ?? "checked"}\n`,
			);
			return;
		}
		if (
			result.status === 0 ||
			!output.includes(`Invariant ${invariant} is violated`)
		)
			throw new Error(`${name} did not violate ${invariant}:\n${output}`);
		process.stdout.write(`${name}: ${invariant} counterexample found\n`);
	};
}
