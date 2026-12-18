import { execFile } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { type CheckResult, CheckStatus } from "@stryker-mutator/api/check";
import type { Mutant, StrykerOptions } from "@stryker-mutator/api/core";
import type { Logger } from "@stryker-mutator/api/logging";
import {
	commonTokens,
	declareClassPlugin,
	PluginKind,
	tokens,
} from "@stryker-mutator/api/plugin";

const run = promisify(execFile);
const TSRS = resolve("node_modules/.bin/tsrs");
const SPECIFIER =
	/(\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(["'])(\.\.?\/[^"']+)\2/g;
const DIAGNOSTIC = /^(.+?)\(\d+,\d+\): error TS\d+: /;
const GROUP_SIZE = 64;

export function offsetOf(
	text: string,
	position: Readonly<{ line: number; column: number }>,
): number {
	let offset = 0;
	for (let line = 0; line < position.line; line++) {
		const next = text.indexOf("\n", offset);
		if (next === -1) throw new Error(`line ${position.line} is past the end`);
		offset = next + 1;
	}
	return offset + position.column;
}

export function applyMutant(
	text: string,
	mutant: Pick<Mutant, "location" | "replacement">,
): string {
	const start = offsetOf(text, mutant.location.start);
	const end = offsetOf(text, mutant.location.end);
	return `${text.slice(0, start)}${mutant.replacement}${text.slice(end)}`;
}

export function relativeImports(file: string, text: string): string[] {
	return [...text.matchAll(SPECIFIER)].map((m) =>
		resolve(dirname(file), (m[3] ?? "").replace(/\.js$/, ".ts")),
	);
}

export function rewriteImports(
	file: string,
	text: string,
	nameOf: (target: string) => string | undefined,
): string {
	return text.replace(SPECIFIER, (whole, lead, quote, spec: string) => {
		const target = resolve(dirname(file), spec.replace(/\.js$/, ".ts"));
		const name = nameOf(target);
		if (name === undefined) return whole;
		const rel = relative(dirname(file), join(dirname(target), name)).replace(
			/\.ts$/,
			".js",
		);
		return `${lead}${quote}${rel.startsWith(".") ? rel : `./${rel}`}${quote}`;
	});
}

export function importersOf(
	sources: ReadonlyMap<string, string>,
): Map<string, Set<string>> {
	const direct = new Map<string, Set<string>>();
	for (const [file, text] of sources)
		for (const target of relativeImports(file, text))
			if (sources.has(target))
				direct.set(target, (direct.get(target) ?? new Set()).add(file));
	const closure = new Map<string, Set<string>>();
	for (const file of sources.keys()) {
		const seen = new Set<string>();
		const queue = [...(direct.get(file) ?? [])];
		for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
			if (seen.has(next) || next === file) continue;
			seen.add(next);
			queue.push(...(direct.get(next) ?? []));
		}
		closure.set(file, seen);
	}
	return closure;
}

export function isStale(name: string): boolean {
	const pid = /^tsrs-(\d+)$/.exec(name)?.[1];
	if (pid === undefined) return false;
	try {
		process.kill(Number(pid), 0);
		return false;
	} catch {
		return true;
	}
}

export function packageDirOf(file: string, top: string): string | undefined {
	for (let dir = dirname(file); dir.startsWith(top); dir = dirname(dir))
		if (existsSync(join(dir, "package.json"))) return dir;
	return undefined;
}

type Options = StrykerOptions & { tsconfigFile?: string };

export class TsrsChecker {
	static inject = tokens(commonTokens.logger, commonTokens.options);
	private readonly top = resolve(".");
	private readonly scratch = resolve(".stryker-tmp");
	private readonly root = join(this.scratch, `tsrs-${process.pid}`);
	private readonly tsconfig: string;
	private readonly logger: Logger;
	private sources = new Map<string, string>();
	private importers = new Map<string, Set<string>>();
	private readonly written = new Set<string>();

	constructor(logger: Logger, options: Options) {
		this.logger = logger;
		this.tsconfig = resolve(options.tsconfigFile ?? "tsconfig.json");
	}

	async init(): Promise<void> {
		const { stdout } = await run(
			TSRS,
			["-p", this.tsconfig, "--listFilesOnly"],
			{
				maxBuffer: 1 << 26,
			},
		);
		const files = stdout
			.split("\n")
			.map((line) => line.trim())
			.filter(
				(f) =>
					f.endsWith(".ts") &&
					!f.endsWith(".d.ts") &&
					!f.includes("/node_modules/") &&
					f.startsWith(this.top),
			);
		this.sources = new Map(files.map((f) => [f, readFileSync(f, "utf8")]));
		this.importers = importersOf(this.sources);
		if (existsSync(this.scratch))
			for (const name of readdirSync(this.scratch))
				if (isStale(name))
					rmSync(join(this.scratch, name), { recursive: true, force: true });
		process.once("exit", () => this.removeMirror());
		for (const signal of ["SIGINT", "SIGTERM"] as const)
			process.once(signal, () => {
				this.removeMirror();
				process.exit(1);
			});
		for (const dir of new Set(files.map((f) => packageDirOf(f, this.top)))) {
			if (dir === undefined) continue;
			const copy = this.mirrorOf(dir);
			mkdirSync(copy, { recursive: true });
			copyFileSync(join(dir, "package.json"), join(copy, "package.json"));
			if (existsSync(join(dir, "node_modules")))
				symlinkSync(
					join(dir, "node_modules"),
					join(copy, "node_modules"),
					"dir",
				);
		}
		for (const [file, text] of this.sources) {
			mkdirSync(dirname(this.mirrorOf(file)), { recursive: true });
			writeFileSync(this.mirrorOf(file), text);
		}
		const errors = await this.compile([]);
		if (errors.size > 0)
			throw new Error(
				`tsrs found errors in the unmutated program: ${[...errors.values()].flat().join("\n")}`,
			);
		this.logger.info(
			`tsrs checker ready: ${this.sources.size} source files mirrored in ${relative(this.top, this.root)}`,
		);
	}

	group(mutants: Mutant[]): Promise<string[][]> {
		const inside = mutants.filter((m) => this.sources.has(resolve(m.fileName)));
		const outside = mutants.filter(
			(m) => !this.sources.has(resolve(m.fileName)),
		);
		const groups: string[][] =
			outside.length > 0 ? [outside.map((m) => m.id)] : [];
		for (let i = 0; i < inside.length; i += GROUP_SIZE)
			groups.push(inside.slice(i, i + GROUP_SIZE).map((m) => m.id));
		return Promise.resolve(groups);
	}

	async check(mutants: Mutant[]): Promise<Record<string, CheckResult>> {
		const inside = mutants.filter((m) => this.sources.has(resolve(m.fileName)));
		const errors = await this.compile(inside);
		return Object.fromEntries(
			mutants.map((m): [string, CheckResult] => {
				const reasons = errors.get(m.id);
				return [
					m.id,
					reasons === undefined
						? { status: CheckStatus.Passed }
						: { status: CheckStatus.CompileError, reason: reasons.join("\n") },
				];
			}),
		);
	}

	dispose(): Promise<void> {
		this.removeMirror();
		return Promise.resolve();
	}

	private removeMirror(): void {
		rmSync(this.root, { recursive: true, force: true });
	}

	private mirrorOf(file: string): string {
		return join(this.root, relative(this.top, file));
	}

	private variant(id: string, file: string): string {
		return `m${id}__${basename(file)}`;
	}

	private async compile(
		mutants: readonly Mutant[],
	): Promise<Map<string, string[]>> {
		const roots = [...this.sources.keys()].map((f) => this.mirrorOf(f));
		const owner = new Map<string, string>();
		for (const mutant of mutants) {
			const file = resolve(mutant.fileName);
			const closure = new Set([file, ...(this.importers.get(file) ?? [])]);
			for (const member of closure) {
				const source = this.sources.get(member) ?? "";
				const text = member === file ? applyMutant(source, mutant) : source;
				const copy = join(
					dirname(this.mirrorOf(member)),
					this.variant(mutant.id, member),
				);
				writeFileSync(
					copy,
					rewriteImports(member, text, (t) =>
						closure.has(t) ? this.variant(mutant.id, t) : undefined,
					),
				);
				this.written.add(copy);
				roots.push(copy);
				owner.set(copy, mutant.id);
			}
		}
		const config = join(this.root, "tsconfig.json");
		writeFileSync(
			config,
			JSON.stringify({ extends: this.tsconfig, files: roots }),
		);
		try {
			const out = await run(
				TSRS,
				["-p", config, "--noEmit", "--pretty", "false"],
				{ maxBuffer: 1 << 26 },
			).then(
				(r) => r.stdout,
				(e: { stdout?: string; code?: number }) => {
					if (e.code !== 2 || e.stdout === undefined) throw e;
					return e.stdout;
				},
			);
			const errors = new Map<string, string[]>();
			for (const line of out.split("\n")) {
				const match = DIAGNOSTIC.exec(line);
				if (match === null) continue;
				const id = owner.get(resolve(match[1] ?? "")) ?? "";
				errors.set(id, [...(errors.get(id) ?? []), line]);
			}
			return errors;
		} finally {
			for (const file of this.written) rmSync(file, { force: true });
			this.written.clear();
		}
	}
}

export const strykerPlugins = [
	declareClassPlugin(PluginKind.Checker, "tsrs", TsrsChecker),
];
