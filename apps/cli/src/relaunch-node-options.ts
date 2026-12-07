import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const FLAGS: ReadonlySet<string> = new Set([
	"--no-warnings",
	"--no-deprecation",
	"--trace-warnings",
	"--trace-deprecation",
	"--throw-deprecation",
	"--pending-deprecation",
	"--trace-uncaught",
	"--enable-source-maps",
	"--experimental-strip-types",
	"--no-experimental-strip-types",
	"--experimental-transform-types",
	"--use-openssl-ca",
	"--use-bundled-ca",
	"--use-system-ca",
]);

const VALUED: ReadonlySet<string> = new Set([
	"--max-old-space-size",
	"--stack-size",
	"--stack-trace-limit",
	"--unhandled-rejections",
	"--disable-warning",
]);

export type NodeOptionsInput = Readonly<{
	execArgv: readonly string[];

	nodeOptions: string | undefined;

	cwd: string;

	typeScriptLoader?: string | undefined;
}>;

export type NodeOptionsForRun = Readonly<{
	execArgv: readonly string[];

	nodeOptions: string | undefined;

	left: readonly string[];
}>;

interface NodeOption {
	readonly name: string;

	readonly inline: string | undefined;

	readonly tokens: readonly string[];
}

function optionsOf(tokens: readonly string[]): NodeOption[] {
	const options: NodeOption[] = [];
	for (let index = 0; index < tokens.length; index += 1) {
		const token = tokens[index] ?? "";
		const next = tokens[index + 1];
		const takesNext =
			token.startsWith("-") && next !== undefined && !next.startsWith("-");
		const equals = token.indexOf("=");
		options.push({
			name: equals === -1 ? token : token.slice(0, equals),
			inline: equals === -1 ? undefined : token.slice(equals + 1),
			tokens: takesNext ? [token, next] : [token],
		});
		if (takesNext) index += 1;
	}
	return options;
}

function defaultTypeScriptLoader(): string | undefined {
	try {
		return createRequire(import.meta.url).resolve("tsx");
	} catch {
		return undefined;
	}
}

function resolvesTo(specifier: string, cwd: string, target: string): boolean {
	try {
		const path = specifier.startsWith("file:")
			? fileURLToPath(specifier)
			: createRequire(join(cwd, "[relaunch]")).resolve(specifier);
		return realpathSync(path) === realpathSync(target);
	} catch {
		return false;
	}
}

function passes(
	option: NodeOption,
	cwd: string,
	loader: string | undefined,
): boolean {
	const separate = option.tokens[1];
	if (FLAGS.has(option.name)) {
		return option.inline === undefined && separate === undefined;
	}
	if (VALUED.has(option.name)) {
		return option.inline !== undefined && separate === undefined;
	}
	if (option.name !== "--import" || loader === undefined) return false;
	const specifier = option.inline ?? separate;
	return specifier !== undefined && resolvesTo(specifier, cwd, loader);
}

function reduce(
	tokens: readonly string[],
	cwd: string,
	loader: string | undefined,
) {
	const kept: string[] = [];
	const left: string[] = [];
	for (const option of optionsOf(tokens)) {
		if (passes(option, cwd, loader)) kept.push(...option.tokens);
		else left.push(option.name);
	}
	return { kept, left };
}

export function nodeOptionsForRun(input: NodeOptionsInput): NodeOptionsForRun {
	const loader =
		"typeScriptLoader" in input
			? input.typeScriptLoader
			: defaultTypeScriptLoader();
	const fromArgv = reduce(input.execArgv, input.cwd, loader);
	const text = input.nodeOptions?.trim() ?? "";
	if (text === "") {
		return {
			execArgv: fromArgv.kept,
			nodeOptions: undefined,
			left: fromArgv.left,
		};
	}

	if (/["'\\]/u.test(text)) {
		return {
			execArgv: fromArgv.kept,
			nodeOptions: undefined,
			left: [...fromArgv.left, "NODE_OPTIONS"],
		};
	}
	const fromEnv = reduce(text.split(/\s+/u), input.cwd, loader);
	return {
		execArgv: fromArgv.kept,
		nodeOptions: fromEnv.kept.length > 0 ? fromEnv.kept.join(" ") : undefined,
		left: [...fromArgv.left, ...fromEnv.left],
	};
}
