import { execFile } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { compile as compileTypes } from "json-schema-to-typescript";
import { isJsonObject, type JsonObject } from "./json.js";

const require = createRequire(import.meta.url);
type AjvOptions = Readonly<{
	code: Readonly<{ source: boolean; esm: boolean; optimize: boolean }>;
	strict: boolean;
	strictTypes: boolean;
	strictTuples: boolean;
	strictRequired: boolean;
	allowMatchingProperties: boolean;
	allErrors: boolean;
	inlineRefs: boolean;
	unicodeRegExp: boolean;
	validateFormats: boolean;
}>;

type AjvInstance = { addSchema(schema: JsonObject): AjvInstance };

const { default: Ajv2020 } = require("ajv/dist/2020.js") as {
	default: new (options: AjvOptions) => AjvInstance;
};
const { toSafeString } =
	require("json-schema-to-typescript/dist/src/utils.js") as {
		toSafeString: (name: string) => string;
	};
const { default: standaloneCode } = require("ajv/dist/standalone/index.js") as {
	default: (ajv: AjvInstance, refs: Readonly<Record<string, string>>) => string;
};

export type CueFinding = Readonly<{
	construct: string;
	at: string;
	via?: string;
}>;

export type CueDefinition = Readonly<{
	name: string;
	package: string;
	file: string;
	line: number;
	supported: boolean;
	unsupported?: readonly CueFinding[];
	schema?: JsonObject;
}>;

export type CueDirResult = Readonly<{
	dir: string;
	definitions: readonly CueDefinition[] | null;
}>;

function run(
	command: string,
	args: readonly string[],
	cwd: string,
): Promise<string> {
	return new Promise((resolvePromise, reject) => {
		execFile(
			command,
			[...args],
			{ cwd, encoding: "utf8", maxBuffer: 512 * 1024 * 1024 },
			(error, stdout, stderr) => {
				if (error) {
					reject(
						new Error(
							(error as NodeJS.ErrnoException).code === "ENOENT"
								? `command not found: ${command} (install the Go toolchain pinned in mise.toml)`
								: `${command} ${args.join(" ")} failed: ${stderr || error.message}`,
						),
					);
					return;
				}
				resolvePromise(stdout);
			},
		);
	});
}

const CUE_TS_DIR = fileURLToPath(new URL("../../cue-ts/", import.meta.url));

let build: Promise<string> | undefined;

export function buildCueTs(): Promise<string> {
	build ??= (async () => {
		const out = join(
			await mkdtemp(join(tmpdir(), "hobo-cue-ts-")),
			process.platform === "win32" ? "cue-ts.exe" : "cue-ts",
		);
		await run("go", ["build", "-o", out, "."], CUE_TS_DIR);
		return out;
	})();
	return build;
}

export async function cueDefinitions(
	repoRoot: string,
	dataModelsDir: string,
): Promise<readonly CueDefinition[]> {
	const binary = await buildCueTs();
	const results = JSON.parse(
		await run(binary, ["schemas", dataModelsDir], repoRoot),
	) as CueDirResult[];
	return results.flatMap((result) => result.definitions ?? []);
}

const RUNTIME_INLINES = new Map([
	[
		"ajv/dist/runtime/ucs2length",
		`function (str) { let length = 0; for (const _ of str) length++; return length; }`,
	],
	[
		"ajv/dist/runtime/equal",
		`function equal(a, b) {
	if (a === b) return true;
	if (a && b && typeof a === "object" && typeof b === "object") {
		if (Array.isArray(a) !== Array.isArray(b)) return false;
		if (Array.isArray(a)) return a.length === b.length && a.every((x, i) => equal(x, b[i]));
		const keys = Object.keys(a);
		if (keys.length !== Object.keys(b).length) return false;
		return keys.every((k) => Object.hasOwn(b, k) && equal(a[k], b[k]));
	}
	return a !== a && b !== b;
}`,
	],
]);

function ajvFor(): AjvInstance {
	return new Ajv2020({
		code: { source: true, esm: true, optimize: true },
		strict: true,
		strictTypes: false,
		strictTuples: false,
		strictRequired: false,
		allowMatchingProperties: true,
		allErrors: false,
		inlineRefs: false,
		unicodeRegExp: true,
		validateFormats: false,
	});
}

function inlineRuntime(code: string): string {
	const inlined = code.replace(
		/require\("([^"]+)"\)\.default/g,
		(_, module: string) => {
			const inline = RUNTIME_INLINES.get(module);
			if (!inline)
				throw new Error(
					`generated validator needs unsupported runtime ${module}`,
				);
			return `(${inline})`;
		},
	);
	if (/\brequire\(/.test(inlined))
		throw new Error("generated validator still requires a runtime module");
	return inlined.replace(/^"use strict";/, "");
}

function stable<T>(value: T): string {
	return JSON.stringify(value, (_, entry) =>
		isJsonObject(entry)
			? Object.fromEntries(
					Object.keys(entry)
						.sort()
						.map((key) => [key, entry[key]]),
				)
			: entry,
	);
}

export type CuePackageSchema = Readonly<{
	base: string;
	schema: JsonObject;
	roots: readonly string[];
}>;

export function packageSchema(
	base: string,
	definitions: readonly CueDefinition[],
): CuePackageSchema {
	const defs: Record<string, JsonObject> = {};
	const untitled = (value: JsonObject) => {
		const { title: _title, ...rest } = value;
		return stable(rest);
	};
	const roots: string[] = [];
	const supported = definitions.filter(
		(definition) => definition.supported && definition.schema,
	);
	for (const definition of supported) {
		const {
			$defs: _defs,
			$schema: _schema,
			$id: _id,
			...root
		} = definition.schema ?? {};
		defs[definition.name] = { ...root, title: toSafeString(definition.name) };
		roots.push(definition.name);
	}
	const names = new Set(roots.map(toSafeString));
	if (names.size !== roots.length)
		throw new Error(
			`CUE definition names collide as TypeScript names: ${roots.join(", ")}`,
		);
	for (const definition of supported) {
		const nested = definition.schema?.$defs;
		if (!isJsonObject(nested)) continue;
		for (const [key, value] of Object.entries(nested)) {
			if (!isJsonObject(value))
				throw new Error(`cue-ts emitted a non-object $defs/${key}`);
			const existing = defs[key];
			if (!existing) defs[key] = value;
			else if (!roots.includes(key) && untitled(existing) !== untitled(value))
				throw new Error(
					`cue-ts lowered $defs/${key} differently for #${definition.name}`,
				);
		}
	}
	return {
		base,
		roots,
		schema: {
			$schema: "https://json-schema.org/draft/2020-12/schema",
			$id: `${base}definitions.json`,
			title: "CueDefinitions",
			type: "object",
			properties: Object.fromEntries(
				roots.map((name) => [name, { $ref: `#/$defs/${name}` }]),
			),
			additionalProperties: false,
			$defs: defs,
		},
	};
}

export function validatorSource(pkg: CuePackageSchema, header: string): string {
	const ajv = ajvFor();
	ajv.addSchema(structuredClone(pkg.schema));
	for (const name of pkg.roots)
		ajv.addSchema({
			$schema: "https://json-schema.org/draft/2020-12/schema",
			$id: `${pkg.base}${name}.json`,
			$ref: `definitions.json#/$defs/${name}`,
		});
	const code = standaloneCode(
		ajv,
		Object.fromEntries(
			pkg.roots.map((name) => [toSafeString(name), `${pkg.base}${name}.json`]),
		) as never,
	);
	return `${header}// @ts-nocheck\n${inlineRuntime(code)}\n`;
}

export async function typesSource(
	pkg: CuePackageSchema,
	header: string,
): Promise<string> {
	const source = await compileTypes(
		structuredClone(pkg.schema) as never,
		"CueDefinitions",
		{
			bannerComment: header.trimEnd(),
			additionalProperties: false,
			unreachableDefinitions: false,
			format: false,
			strictIndexSignatures: true,
		},
	);
	for (const name of pkg.roots.map(toSafeString))
		if (
			!new RegExp(
				`^export (type|interface) ${name.replaceAll("$", "\\$")}\\b`,
				"m",
			).test(source)
		)
			throw new Error(`json-schema-to-typescript did not declare ${name}`);
	return source.endsWith("\n") ? source : `${source}\n`;
}

export function parserSource(
	pkg: CuePackageSchema,
	runtimeImport: string,
	header: string,
): string {
	const types = pkg.roots.map(toSafeString);
	const lines = [
		`${header}import { type CueCheck, cueParser, type Parsed } from "${runtimeImport}";`,
		`import type { ${types.join(", ")} } from "./types.js";`,
		`import { ${types.map((name) => `${name} as validate${name}`).join(", ")} } from "./validate.js";`,
	];
	for (const [index, cue] of pkg.roots.entries()) {
		const name = types[index] ?? cue;
		lines.push(
			"",
			`export type Parsed${name} = Parsed<"${cue}", ${name}>;`,
			"",
			`const ${name}Parser = cueParser<"${cue}", ${name}>("${cue}", validate${name});`,
			"",
			`export function parse${name}(value: unknown): Parsed${name} {`,
			`\treturn ${name}Parser.parse(value);`,
			"}",
			"",
			`export function check${name}(value: unknown): CueCheck<"${cue}", ${name}> {`,
			`\treturn ${name}Parser.check(value);`,
			"}",
		);
	}
	return `${lines.join("\n")}\n`;
}

export function jsonSchemaSource(
	pkg: CuePackageSchema,
	header: string,
): string {
	return `${header}export const definitions = ${JSON.stringify(pkg.schema, null, "\t")};\n`;
}

export async function emitCuePackage(
	dataModels: string,
	definitions: readonly CueDefinition[],
	runtimeImport: string,
	options: Readonly<{ jsonSchema?: boolean }> = {},
): Promise<Map<string, string>> {
	const files = new Map<string, string>([
		["coverage.json", coverageSource(definitions)],
	]);
	const packages = [...new Set(definitions.map((d) => d.package))].sort();
	for (const cuePackage of packages) {
		const folder = cuePackage || "unnamed";
		const pkg = packageSchema(
			`https://cue.hobo.invalid/${folder}/`,
			definitions.filter((d) => d.package === cuePackage),
		);
		if (pkg.roots.length === 0) continue;
		const header = `// Code generated by hobo-codegen from ${dataModels} (package ${folder}). DO NOT EDIT.\n`;
		files.set(`${folder}/types.ts`, await typesSource(pkg, header));
		files.set(`${folder}/validate.ts`, validatorSource(pkg, header));
		files.set(`${folder}/parse.ts`, parserSource(pkg, runtimeImport, header));
		if (options.jsonSchema)
			files.set(`${folder}/schema.ts`, jsonSchemaSource(pkg, header));
	}
	return files;
}

export function typeName(definition: string): string {
	return toSafeString(definition);
}

type CoverageEntry = {
	name: string;
	file: string;
	line: number;
	supported: boolean;
	unsupported?: readonly CueFinding[];
};

export function coverageSource(definitions: readonly CueDefinition[]): string {
	return `${JSON.stringify(
		{
			supported: definitions.filter((definition) => definition.supported)
				.length,
			total: definitions.length,
			definitions: definitions.map((definition) => {
				const entry: CoverageEntry = {
					name: definition.name,
					file: definition.file,
					line: definition.line,
					supported: definition.supported,
				};
				if (definition.unsupported?.length)
					entry.unsupported = definition.unsupported;
				return entry;
			}),
		},
		null,
		2,
	)}\n`;
}
