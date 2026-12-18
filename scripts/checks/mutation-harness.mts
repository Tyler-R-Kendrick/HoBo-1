import { spawn, spawnSync } from "node:child_process";
import {
	closeSync,
	copyFileSync,
	cpSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runModelCheck } from "../lib/model-check.mts";

export const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));

export interface ModelMutant {
	label: string;
	model: string;
	invariant: string;
	before?: string;
	after?: string;
	constants?: string;
	config?: string;
}

function mutate(
	text: string,
	label: string,
	before?: string,
	after?: string,
): string {
	if (before === undefined || after === undefined) return text;
	if (text.split(before).length !== 2)
		throw new Error(`${label}: mutation site is not unique`);
	return text.replace(before, () => after);
}

function checkModel(
	cwd: string,
	config: string,
	model: string,
	timeoutMs?: number,
) {
	const baseOptions = { cwd, maxBuffer: 256 * 1024 * 1024 };
	const options =
		timeoutMs === undefined ? baseOptions : { ...baseOptions, timeoutMs };
	const result = runModelCheck(
		["-workers", "1", "-config", config, `${model}.tla`],
		options,
	);
	if (result.error) throw result.error;
	return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

function mutantConfig(
	baseline: string,
	constants: string | undefined,
	invariant: string,
): string {
	const lines = constants ? [`CONSTANTS ${constants}`] : [];
	let inConstants = false;
	for (const line of baseline.split("\n")) {
		const stripped = line.trim();
		if (!stripped) continue;
		if (stripped.startsWith("CONSTANT")) {
			inConstants = true;
			continue;
		}
		if (
			stripped.startsWith("SPECIFICATION") ||
			stripped.startsWith("INVARIANT")
		) {
			inConstants = false;
			continue;
		}
		if (!inConstants) lines.push(line);
	}
	return [...lines, "SPECIFICATION Spec", `INVARIANT ${invariant}`, ""].join(
		"\n",
	);
}

export function killModelMutants(
	models: string,
	cases: readonly ModelMutant[],
	options: { baseline?: boolean; timeoutMs?: number } = {},
): void {
	const verifiedBaselines = new Set<string>();
	const scratch = mkdtempSync(path.join(os.tmpdir(), "hobo-model-mutants-"));
	try {
		for (const mutant of cases) {
			const source = readFileSync(
				path.join(models, `${mutant.model}.tla`),
				"utf8",
			);
			const baselineConfig = readFileSync(
				path.join(models, mutant.config ?? `${mutant.model}.cfg`),
				"utf8",
			);
			writeFileSync(path.join(scratch, `${mutant.model}.tla`), source);
			const baselineIdentity = JSON.stringify([
				mutant.model,
				source,
				baselineConfig,
			]);
			if (options.baseline && !verifiedBaselines.has(baselineIdentity)) {
				writeFileSync(path.join(scratch, "Baseline.cfg"), baselineConfig);
				const baseline = checkModel(
					scratch,
					"Baseline.cfg",
					mutant.model,
					options.timeoutMs,
				);
				if (
					baseline.status !== 0 ||
					/Invariant [\s\S]* is violated/u.test(baseline.output)
				)
					throw new Error(
						`${mutant.label}: unmutated model failed\n${baseline.output}`,
					);
				verifiedBaselines.add(baselineIdentity);
			}
			writeFileSync(
				path.join(scratch, `${mutant.model}.tla`),
				mutate(source, mutant.label, mutant.before, mutant.after),
			);
			const config = options.baseline
				? mutantConfig(baselineConfig, mutant.constants, mutant.invariant)
				: baselineConfig;
			writeFileSync(path.join(scratch, "Mutant.cfg"), config);
			const result = checkModel(
				scratch,
				"Mutant.cfg",
				mutant.model,
				options.timeoutMs,
			);
			if (
				result.status === 0 ||
				!result.output.includes(`Invariant ${mutant.invariant} is violated`)
			)
				throw new Error(
					`${mutant.label}: expected ${mutant.invariant} counterexample\n${result.output}`,
				);
			process.stdout.write(
				`Expected counterexample: ${mutant.label} / ${mutant.invariant}\n`,
			);
		}
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

export interface CodeMutant {
	label: string;
	source: string;
	before: string;
	after: string;
	test: string;
	pattern: string;
	killed?: (output: string) => boolean;
}

export function killCodeMutants(options: {
	pkg: string;
	config: string;
	cases: readonly CodeMutant[];
	restore: readonly string[];
	env?: (scratch: string) => Record<string, string>;
	timeoutMs?: number;
}): void {
	const directory = mkdtempSync(path.join(os.tmpdir(), "hobo-code-mutants-"));
	try {
		const scratch = path.join(directory, options.pkg);
		const pkg = path.join(REPO_ROOT, options.pkg);
		mkdirSync(path.dirname(scratch), { recursive: true });
		copyFileSync(
			path.join(REPO_ROOT, "tsconfig.base.json"),
			path.join(directory, "tsconfig.base.json"),
		);
		cpSync(pkg, scratch, {
			recursive: true,
			filter: (file) =>
				!["node_modules", "dist", ".turbo"].includes(path.basename(file)),
		});
		symlinkSync(
			path.join(pkg, "node_modules"),
			path.join(scratch, "node_modules"),
			"dir",
		);
		const env = { ...process.env, ...options.env?.(directory) };
		const sources = [...new Set(options.cases.map((mutant) => mutant.source))];
		const original = new Map(
			sources.map((source) => [
				source,
				readFileSync(path.join(scratch, source), "utf8"),
			]),
		);
		const reset = () => {
			for (const [source, text] of original)
				writeFileSync(path.join(scratch, source), text);
		};
		const vitest = (test: string, pattern: string) => {
			const result = spawnSync(
				process.execPath,
				[
					path.join(REPO_ROOT, "node_modules/vitest/vitest.mjs"),
					"run",
					test,
					"--root",
					scratch,
					"--config",
					options.config,
					"--maxWorkers=1",
					"--no-file-parallelism",
					"--testNamePattern",
					pattern,
				],
				{
					cwd: REPO_ROOT,
					env,
					encoding: "utf8",
					timeout: options.timeoutMs,
					maxBuffer: 256 * 1024 * 1024,
				},
			);
			if (result.error) throw result.error;
			return {
				status: result.status,
				output: `${result.stdout}${result.stderr}`,
			};
		};
		for (const mutant of options.cases) {
			reset();
			const text = original.get(mutant.source) ?? "";
			writeFileSync(
				path.join(scratch, mutant.source),
				mutate(text, mutant.label, mutant.before, mutant.after),
			);
			const result = vitest(mutant.test, mutant.pattern);
			const killed =
				mutant.killed?.(result.output) ??
				result.output.includes(mutant.pattern);
			if (result.status === 0 || !killed)
				throw new Error(
					`${mutant.label}: expected generated counterexample\n${result.output}`,
				);
			process.stdout.write(
				`Expected generated counterexample: ${mutant.label}\n`,
			);
		}
		reset();
		for (const test of options.restore) {
			const result = vitest(test, ".*");
			if (result.status !== 0)
				throw new Error(`restored ${test} failed\n${result.output}`);
			process.stdout.write(`Restored implementation passed: ${test}\n`);
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

export const SCRATCH_IGNORES = ["node_modules", "dist", ".turbo", "coverage"];

export function repoPath(...parts: string[]): string {
	return path.join(REPO_ROOT, ...parts);
}

export function tempDirectory(prefix: string, parent = os.tmpdir()): string {
	return mkdtempSync(path.join(parent, prefix));
}

export function removeDirectory(directory: string): void {
	rmSync(directory, { recursive: true, force: true });
}

export async function withTempDirectory<T>(
	prefix: string,
	body: (directory: string) => Promise<T>,
): Promise<T> {
	const directory = tempDirectory(prefix);
	try {
		return await body(directory);
	} finally {
		removeDirectory(directory);
	}
}

export function copyTree(
	source: string,
	target: string,
	ignore: readonly string[] = [],
): void {
	cpSync(source, target, {
		recursive: true,
		dereference: true,
		preserveTimestamps: true,
		errorOnExist: true,
		force: false,
		filter: (file) => file === source || !ignore.includes(path.basename(file)),
	});
}

export function copyPackage(
	source: string,
	scratch: string,
	options: { unlinkTsconfig?: boolean } = {},
): string {
	copyTree(source, scratch, SCRATCH_IGNORES);
	symlinkSync(
		path.join(source, "node_modules"),
		path.join(scratch, "node_modules"),
		"dir",
	);
	if (options.unlinkTsconfig ?? true)
		rmSync(path.join(scratch, "tsconfig.json"));
	return scratch;
}

export function occurrences(text: string, needle: string): number {
	return text.split(needle).length - 1;
}

export function replaceOnce(
	text: string,
	before: string,
	after: string,
): string {
	return text.replace(before, () => after);
}

export function replaceEvery(
	text: string,
	before: string,
	after: string,
): string {
	return text.replaceAll(before, () => after);
}

export function replaceUnique(
	text: string,
	label: string,
	before: string,
	after: string,
): string {
	const found = occurrences(text, before);
	if (found !== 1)
		throw new Error(`${label}: expected one mutation site, found ${found}`);
	return replaceOnce(text, before, after);
}

export function replacePattern(
	text: string,
	pattern: RegExp,
	after: string,
	count = 0,
): [string, number] {
	let replaced = 0;
	const global = new RegExp(
		pattern.source,
		pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`,
	);
	const result = text.replace(global, (match) => {
		if (count > 0 && replaced >= count) return match;
		replaced += 1;
		return after;
	});
	return [result, replaced];
}

export interface CommandResult {
	status: number | null;
	output: string;
}

export function runCommand(
	command: string,
	args: readonly string[],
	options: {
		cwd?: string;
		env?: NodeJS.ProcessEnv;
		timeoutMs?: number;
		inherit?: boolean;
		log?: string;
	} = {},
): Promise<CommandResult> {
	const logDirectory = options.log ? undefined : tempDirectory("hobo-run-");
	const log = options.log ?? path.join(logDirectory ?? "", "output.log");
	const descriptor = options.inherit ? undefined : openSync(log, "w");
	return new Promise<CommandResult>((resolve, reject) => {
		const child = spawn(command, args, {
			cwd: options.cwd ?? REPO_ROOT,
			env: options.env ?? process.env,
			stdio:
				descriptor === undefined
					? "inherit"
					: ["ignore", descriptor, descriptor],
		});
		const timer =
			options.timeoutMs === undefined
				? undefined
				: setTimeout(() => {
						child.kill("SIGKILL");
						reject(
							new Error(
								`${command} ${args.join(" ")} timed out after ${options.timeoutMs} ms`,
							),
						);
					}, options.timeoutMs);
		child.on("error", reject);
		child.on("close", (status) => {
			if (timer) clearTimeout(timer);
			resolve({
				status,
				output: descriptor === undefined ? "" : readFileSync(log, "utf8"),
			});
		});
	}).finally(() => {
		if (descriptor !== undefined) closeSync(descriptor);
		if (logDirectory) removeDirectory(logDirectory);
	});
}

export function runStateMachine(
	skill: string,
	options: {
		env?: NodeJS.ProcessEnv;
		timeoutMs?: number;
		inherit?: boolean;
		log?: string;
	} = {},
): Promise<CommandResult> {
	return runCommand("bash", ["scripts/checks/state-machine.sh", skill], {
		...options,
		cwd: REPO_ROOT,
	});
}

export function runVitest(
	args: readonly string[],
	options: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<CommandResult> {
	return runCommand(
		"node",
		[path.join(REPO_ROOT, "node_modules/vitest/vitest.mjs"), "run", ...args],
		{ ...options, cwd: REPO_ROOT },
	);
}

export function workerCount(name: string, fallback: number): number {
	return Number.parseInt(process.env[name] ?? String(fallback), 10);
}

export async function eachInPool<T>(
	items: readonly T[],
	workers: number,
	body: (item: T) => Promise<void>,
	options: { stopOnFailure?: boolean } = {},
): Promise<void> {
	const failures: { index: number; error: unknown }[] = [];
	let next = 0;
	const worker = async () => {
		for (
			let index = next++;
			index < items.length && !(options.stopOnFailure && failures.length > 0);
			index = next++
		) {
			try {
				await body(items[index] as T);
			} catch (error) {
				failures.push({ index, error });
			}
		}
	};
	await Promise.all(
		Array.from({ length: Math.max(1, workers) }, () => worker()),
	);
	const first = failures.sort((a, b) => a.index - b.index)[0];
	if (first) throw first.error;
}

export function head(text: string, length: number): string {
	return text.slice(0, length);
}

export function tail(text: string, length: number): string {
	return length <= 0 ? text : text.slice(-length);
}

export function say(line: string): void {
	process.stdout.write(`${line}\n`);
}

export function replaceOccurrence(
	text: string,
	before: string,
	after: string,
	index: number,
): string {
	let end = 0;
	for (let current = 0; current <= index; current += 1) {
		const found = text.indexOf(before, end);
		if (found < 0) throw new Error(`occurrence ${index} not found`);
		end = found + before.length;
	}
	return text.slice(0, end - before.length) + after + text.slice(end);
}

export function assertionFailure(
	output: string,
	expected: string,
	options: { parsing?: boolean } = {},
): boolean {
	return (
		output.includes(expected) &&
		output.includes("AssertionError") &&
		!output.includes("Failed Suites") &&
		!(
			(options.parsing ?? true) &&
			output.includes("Parsing or semantic analysis failed")
		)
	);
}

export function mutatePackage(
	temp: string,
	source: string,
	name: string,
	target: string,
	mutate: (original: string) => string,
): string {
	const scratch = copyPackage(repoPath(source), path.join(temp, name));
	const file = path.join(scratch, target);
	writeFileSync(file, mutate(readFileSync(file, "utf8")));
	return scratch;
}

export async function fullSkillMutants<C>(options: {
	skill: string;
	prefix: string;
	cases: readonly C[];
	name: (mutant: C) => string;
	prepare: (temp: string, mutant: C) => Record<string, string>;
	killed: (output: string, mutant: C) => boolean;
	report?: (name: string, output: string) => string;
	timeoutMs: number;
	workers?: number;
	drain?: boolean;
	killedMessage?: string;
	restore?: boolean;
}): Promise<void> {
	const check = (mutant: C) =>
		withTempDirectory(options.prefix, async (temp) => {
			const name = options.name(mutant);
			const env = { ...process.env, ...options.prepare(temp, mutant) };
			const { status, output } = await runStateMachine(options.skill, {
				env,
				timeoutMs: options.timeoutMs,
			});
			if (status === 0 || !options.killed(output, mutant))
				throw new Error(
					options.report?.(name, output) ??
						`${name}: expected a real-code assertion failure:\n${head(output, 10000)}\n...\n${tail(output, 3000)}`,
				);
			say(
				`${options.killedMessage ?? "Expected full-skill real-code failure"}: ${name}`,
			);
		});
	if (options.workers === undefined)
		for (const mutant of options.cases) await check(mutant);
	else
		await eachInPool(options.cases, options.workers, check, {
			stopOnFailure: !options.drain,
		});
	if (options.restore === false) return;
	const restored = await runStateMachine(options.skill, {
		timeoutMs: options.timeoutMs,
		inherit: true,
	});
	if (restored.status)
		throw new Error(`restored skill failed: ${restored.status}`);
	say("Restored full skill passed");
}

export function pythonRepr(text: string): string {
	const quote = text.includes("'") && !text.includes('"') ? '"' : "'";
	let body = "";
	for (const char of text) {
		const code = char.codePointAt(0) ?? 0;
		if (char === "\\" || char === quote) body += `\\${char}`;
		else if (char === "\n") body += "\\n";
		else if (char === "\r") body += "\\r";
		else if (char === "\t") body += "\\t";
		else if (code < 0x20 || (code >= 0x7f && code < 0xa0))
			body += `\\x${code.toString(16).padStart(2, "0")}`;
		else body += char;
	}
	return `${quote}${body}${quote}`;
}

export function countedReplace(
	text: string,
	before: string,
	after: string,
	count = 1,
	message = (found: number) =>
		`expected ${count} instances of ${pythonRepr(before)}, got ${found}`,
): string {
	const found = occurrences(text, before);
	if (found !== count) throw new Error(message(found));
	return replaceEvery(text, before, after);
}

export interface LoggedRun {
	name: string;
	target?: string;
	mutate?: (text: string) => string;
	expected?: string;
}

export async function loggedSkillMutants(options: {
	skill: string;
	repo: string;
	logPrefix: string;
	packageSource: string;
	scratchName: string;
	rootVariable: string;
	cases: readonly LoggedRun[];
	workers: number;
	checking: (name: string) => string;
	missing: (name: string, log: string) => string;
	restored: LoggedRun;
	restoredChecking: string;
	restoredFailure: (log: string) => string;
}): Promise<void> {
	const out = tempDirectory(options.logPrefix);
	say(`Verification logs: ${out}`);
	const source = path.join(options.repo, options.packageSource);
	const run = async (mutant: LoggedRun, restored: boolean) => {
		const parent = tempDirectory(`${mutant.name}-`, out);
		try {
			const scratch = copyPackage(
				source,
				path.join(parent, options.scratchName),
			);
			if (mutant.mutate && mutant.target) {
				const file = path.join(scratch, mutant.target);
				writeFileSync(file, mutant.mutate(readFileSync(file, "utf8")));
			}
			const log = path.join(out, `${mutant.name}.log`);
			say(restored ? options.restoredChecking : options.checking(mutant.name));
			const result = await runCommand(
				"bash",
				["scripts/checks/state-machine.sh", options.skill],
				{
					cwd: options.repo,
					env: { ...process.env, [options.rootVariable]: scratch },
					timeoutMs: 600_000,
					log,
				},
			);
			if (restored) {
				if (result.status) throw new Error(options.restoredFailure(log));
				say("Restored verification PASS");
				return;
			}
			if (
				result.status === 0 ||
				!assertionFailure(result.output, `FAIL  test/${mutant.expected} >`)
			)
				throw new Error(options.missing(mutant.name, log));
			say(`Expected assertion: ${mutant.name}`);
		} finally {
			removeDirectory(parent);
		}
	};
	const failures: string[] = [];
	await eachInPool(options.cases, options.workers, async (mutant) => {
		try {
			await run(mutant, false);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			failures.push(message);
			say(`FAIL: ${message}`);
		}
	});
	if (failures.length > 0) {
		process.stderr.write(`${failures.join("\n")}\n`);
		process.exit(1);
	}
	await run(options.restored, true);
}

export function vitestIn(
	repo: string,
	args: readonly string[],
	timeoutMs: number,
): Promise<CommandResult> {
	return runCommand(
		"node",
		[path.join(repo, "node_modules/vitest/vitest.mjs"), "run", ...args],
		{ cwd: repo, timeoutMs },
	);
}

export function vitestPassed(result: CommandResult): boolean {
	return result.status === 0 && result.output.includes("Test Files  1 passed");
}

export function vitestFailed(
	result: CommandResult,
	test: string,
	options: { assertion?: boolean } = {},
): boolean {
	return (
		result.status !== 0 &&
		result.output.includes(`FAIL  ${test} >`) &&
		(!options.assertion || result.output.includes("AssertionError")) &&
		!result.output.includes("Failed Suites")
	);
}

export async function withScratchPackage<T>(
	prefix: string,
	source: string,
	name: string,
	body: (scratch: string) => Promise<T>,
): Promise<T> {
	return withTempDirectory(prefix, (base) =>
		body(copyPackage(source, path.join(base, name))),
	);
}

export async function scratchVitestMutants<C>(options: {
	source: string;
	scratchName: string;
	prefix: string;
	config: string;
	test: string;
	cases: readonly C[];
	name: (mutant: C) => string;
	target: (mutant: C) => string;
	mutate: (original: string, mutant: C) => string;
	report: (name: string, output: string) => string;
	restoredFailure: (output: string) => string;
	restoredMessage: string;
	killedMessage?: (name: string) => string;
	assertion?: boolean;
}): Promise<void> {
	const run = (root: string) =>
		vitestIn(
			REPO_ROOT,
			[
				options.test,
				"--root",
				root,
				"--config",
				options.config,
				"--maxWorkers=1",
				"--no-file-parallelism",
			],
			180_000,
		);
	const source = repoPath(options.source);
	for (const mutant of options.cases)
		await withScratchPackage(
			options.prefix,
			source,
			options.scratchName,
			async (scratch) => {
				const name = options.name(mutant);
				const target = path.join(scratch, options.target(mutant));
				writeFileSync(
					target,
					options.mutate(readFileSync(target, "utf8"), mutant),
				);
				const result = await run(scratch);
				if (
					!vitestFailed(result, options.test, {
						assertion: options.assertion ?? true,
					})
				)
					throw new Error(options.report(name, result.output));
				say(
					options.killedMessage?.(name) ??
						`Expected real-code failure: ${name}`,
				);
			},
		);
	const restored = await run(source);
	if (restored.status)
		throw new Error(options.restoredFailure(restored.output));
	say(options.restoredMessage);
}

export interface ControlledMutant {
	name: string;
	file: string;
	test: string;
	pattern: string;
	mutate: (original: string) => string;
	early?: boolean;
}

export async function controlledVitestMutants(options: {
	repo: string;
	prefix: string;
	source: string;
	scratchName: string;
	config: string;
	cases: readonly ControlledMutant[];
	assertion?: boolean;
	timeoutMs?: number;
	tailLength?: number;
	controlFailure?: (name: string, output: string) => string;
	missingFailure?: (name: string, output: string) => string;
}): Promise<void> {
	const length = options.tailLength ?? 5000;
	const controlFailure =
		options.controlFailure ??
		((name, output) => `${name} control failed: ${output}`);
	const missingFailure =
		options.missingFailure ??
		((name, output) => `${name} expected assertion failure missing: ${output}`);
	await withScratchPackage(
		options.prefix,
		path.join(options.repo, options.source),
		options.scratchName,
		async (scratch) => {
			const originals = new Map(
				[...new Set(options.cases.map((mutant) => mutant.file))].map((file) => [
					file,
					readFileSync(path.join(scratch, file), "utf8"),
				]),
			);
			const run = (test: string, pattern: string) =>
				vitestIn(
					options.repo,
					[
						test,
						"--root",
						scratch,
						"--config",
						options.config,
						"--maxWorkers=1",
						"--no-file-parallelism",
						"-t",
						pattern,
					],
					options.timeoutMs ?? 180_000,
				);
			for (const mutant of options.cases) {
				const original = originals.get(mutant.file) ?? "";
				const early = mutant.early ? mutant.mutate(original) : undefined;
				const control = await run(mutant.test, mutant.pattern);
				if (!vitestPassed(control))
					throw new Error(
						controlFailure(mutant.name, tail(control.output, length)),
					);
				say(`Control passed: ${mutant.name}`);
				const target = path.join(scratch, mutant.file);
				writeFileSync(target, early ?? mutant.mutate(original));
				const result = await run(mutant.test, mutant.pattern);
				if (
					!vitestFailed(result, mutant.test, {
						assertion: options.assertion ?? false,
					})
				)
					throw new Error(
						missingFailure(mutant.name, tail(result.output, length)),
					);
				say(`Expected real-code failure: ${mutant.name}`);
				writeFileSync(target, original);
			}
		},
	);
}
