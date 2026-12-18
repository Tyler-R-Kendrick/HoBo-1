import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { defaultHoboHome } from "./hobo-home.js";

let loaded: Promise<unknown> | undefined;
let generation = 0;

export async function importTypeScriptModule(path: string): Promise<object> {
	await typeCheckTypeScriptModule(path);
	loaded ??= import("./typescript-loader.js");
	await loaded;
	generation += 1;
	return import(`${pathToFileURL(path).href}?hobo-import=${generation}`);
}

export class TypeScriptModuleTypeError extends TypeError {
	readonly code = "HOBO_MODULE_TYPE_ERROR";
}

const LOCAL_SPECIFIER =
	/(?:^|[\s;])(?:import|export)\s[^"'`;]*?from\s*["'](\.{1,2}\/[^"']+)["']|import\s*\(\s*["'](\.{1,2}\/[^"']+)["']\s*\)/gu;

function nearestTsconfig(path: string): string | undefined {
	let dir = dirname(path);
	for (;;) {
		const candidate = join(dir, "tsconfig.json");
		if (existsSync(candidate)) return candidate;
		const parent = dirname(dir);
		if (parent === dir) return undefined;
		dir = parent;
	}
}

function localSource(from: string, specifier: string): string | undefined {
	const target = resolve(dirname(from), specifier);
	const stem = target.replace(/\.(?:m|c)?js$/u, "");
	for (const candidate of [
		target,
		`${stem}.ts`,
		`${stem}.mts`,
		`${stem}.cts`,
		`${stem}.tsx`,
		join(target, "index.ts"),
	])
		if (/\.(?:m|c)?tsx?$/u.test(candidate) && existsSync(candidate))
			return candidate;
	return undefined;
}

async function configChain(tsconfig: string): Promise<string[]> {
	const chain: string[] = [];
	let current: string | undefined = tsconfig;
	while (current !== undefined && !chain.includes(current)) {
		chain.push(current);
		const extended: RegExpExecArray | null =
			/"extends"\s*:\s*"(\.{1,2}\/[^"]+)"/u.exec(
				await readFile(current, "utf8"),
			);
		current =
			extended?.[1] === undefined
				? undefined
				: resolve(dirname(current), extended[1]);
	}
	return chain;
}

async function typeCheckKey(
	path: string,
	tsconfig: string | undefined,
): Promise<string> {
	const hash = createHash("sha256");
	hash.update(tsrsVersion());
	for (const config of tsconfig === undefined
		? []
		: await configChain(tsconfig))
		hash.update(`\0${config}\0`).update(await readFile(config));
	const seen = new Set<string>();
	const pending = [path];
	for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
		if (seen.has(file)) continue;
		seen.add(file);
		const source = await readFile(file, "utf8");
		hash.update(`\0${file}\0`).update(source);
		for (const match of source.matchAll(LOCAL_SPECIFIER)) {
			const specifier = match[1] ?? match[2];
			const local =
				specifier === undefined ? undefined : localSource(file, specifier);
			if (local !== undefined) pending.push(local);
		}
	}
	return hash.digest("hex");
}

const require = createRequire(import.meta.url);

function tsrsVersion(): string {
	return String(require("tsrs/package.json").version);
}

function typeRoots(from: string): string[] {
	const roots: string[] = [];
	for (let dir = from; ; dir = dirname(dir)) {
		const candidate = join(dir, "node_modules", "@types");
		if (existsSync(candidate)) roots.push(candidate);
		if (dirname(dir) === dir) return roots;
	}
}

function runTsrs(project: string): Promise<{ ok: boolean; output: string }> {
	const bin = join(
		dirname(require.resolve("tsrs/package.json")),
		"bin",
		"tsrs",
	);
	return new Promise((done) => {
		execFile(
			process.execPath,
			[bin, "-p", project, "--pretty", "false"],
			{ maxBuffer: 16 * 1024 * 1024 },
			(error, stdout, stderr) =>
				done({ ok: error === null, output: `${stdout}${stderr}`.trim() }),
		);
	});
}

interface ProjectConfig {
	extends?: string;
	compilerOptions: object;
	files: string[];
	include: string[];
}

const DEFAULT_COMPILER_OPTIONS = {
	strict: true,
	module: "nodenext",
	moduleResolution: "nodenext",
	target: "es2022",
	types: [],
};

export async function typeCheckTypeScriptModule(
	path: string,
	env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
	const tsconfig = nearestTsconfig(path);
	const cache = join(defaultHoboHome(env), "cache", "module-types");
	const key = await typeCheckKey(path, tsconfig);
	const passed = join(cache, `${key}.pass`);
	if (existsSync(passed)) return;
	await mkdir(cache, { recursive: true });
	const project = join(cache, `${key}.${process.pid}.tsconfig.json`);
	const overrides = {
		noEmit: true,
		rootDir: "/",
		declaration: false,
		declarationMap: false,
		composite: false,
		incremental: false,
		skipLibCheck: true,
		typeRoots: typeRoots(dirname(tsconfig ?? path)),
	};
	const configured: ProjectConfig = {
		compilerOptions: overrides,
		files: [path],
		include: [],
	};
	if (tsconfig === undefined)
		configured.compilerOptions = { ...DEFAULT_COMPILER_OPTIONS, ...overrides };
	else configured.extends = tsconfig;
	await writeFile(project, JSON.stringify(configured));
	try {
		const result = await runTsrs(project);
		if (!result.ok) throw new TypeScriptModuleTypeError(result.output);
		await writeFile(passed, "");
	} finally {
		await rm(project, { force: true });
	}
}
