import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDeclarationCache } from "../src/declaration-cache.js";
import { sourceDiagnostics } from "../src/typescript-diagnostics.js";
import {
	createTypeScriptProjectCodegenEngine,
	overlayCompilerHost,
	sourceCandidate,
} from "../src/typescript-project-engine.js";
import { slow } from "./support/slow.js";

const GENERATED_ROOTS = [
	".hobo/generated/app-imprint",
	"src/_generated/app-imprint",
];

let scratch: string;

const files = {
	"app.ts": [
		'import { shape } from "pkg";',
		"export const total: number = shape.size;",
		'export const wrong: number = "not a number";',
		"export async function later(): Promise<number> { return 1; }",
	].join("\n"),
	"helper.ts": "export function helper(input: string) { return input.nope; }",
	"test/app.test.ts": 'export const inTest: string = 1; import "../app.js";',
	"local.d.ts": "declare const fromLocalDeclarations: Missing;",
	"node_modules/pkg/package.json": '{"name":"pkg","types":"index.d.ts"}',
	"node_modules/pkg/index.d.ts":
		"export declare const shape: { size: number; broken: NotAType };",
	"node_modules/other/index.d.ts": "export declare const other: 1;",
	"node_modules/third/index.d.ts": "export declare const third: 3;",
} satisfies Record<string, string>;

async function project(
	overrides: Readonly<Record<string, string>> = {},
): Promise<string> {
	const root = await mkdtemp(join(scratch, "project-"));
	for (const [path, content] of Object.entries({ ...files, ...overrides })) {
		await mkdir(dirname(join(root, path)), { recursive: true });
		await writeFile(join(root, path), content);
	}
	return root;
}

const baseOptions: ts.CompilerOptions = {
	target: ts.ScriptTarget.ES2022,
	module: ts.ModuleKind.NodeNext,
	moduleResolution: ts.ModuleResolutionKind.NodeNext,
	types: [],
	noEmit: true,
};

function program(root: string, options: ts.CompilerOptions): ts.Program {
	const settings = { ...baseOptions, ...options };
	return ts.createProgram(
		["app.ts", "helper.ts", "test/app.test.ts", "local.d.ts"].map((file) =>
			join(root, file),
		),
		settings,
		overlayCompilerHost(settings, new Map()),
	);
}

const isSourceOf = (root: string) => (file: string) =>
	sourceCandidate(root, file, GENERATED_ROOTS);

const text = (diagnostics: readonly ts.Diagnostic[]) =>
	diagnostics.map(
		(diagnostic) =>
			`${diagnostic.file?.fileName ?? "<global>"}:${diagnostic.start} TS${diagnostic.code} ${ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")}`,
	);

const es2017 = { strict: true, lib: ["lib.es2017.d.ts"] };

const cases = [
	{ name: "strict", options: { strict: true, skipLibCheck: false } },
	{ name: "skipLibCheck", options: { strict: true, skipLibCheck: true } },
	{ name: "no default lib", options: { strict: true, noLib: true } },
	{
		name: "an async generator in a test file, es2017 lib",
		options: es2017,
		test: "export async function* numbers() { yield 1; }",
		global: true,
	},
	{
		name: "`using` in a test file, es2017 lib",
		options: es2017,
		test: "export function scoped() { using held = { [Symbol.dispose]() {} } as never; }",
		global: true,
	},
	{
		name: "`await using` in a test file, es2017 lib",
		options: es2017,
		test: "export async function scoped() { await using held = {} as never; }",
		global: true,
	},
];

beforeAll(async () => {
	scratch = await mkdtemp(join(tmpdir(), "hobo-codegen-diagnostics-"));
});

afterAll(async () => {
	await rm(scratch, { recursive: true, force: true });
});

describe("codegen source diagnostics", { timeout: slow(60_000) }, () => {
	it.each(cases)(
		"match a whole-program check filtered to sources ($name)",
		async ({ options, test, global }) => {
			const root = await project(
				test === undefined ? {} : { "test/app.test.ts": test },
			);
			const isSource = isSourceOf(root);
			const whole = program(root, options);
			const expected = [
				...whole.getSyntacticDiagnostics(),
				...whole.getSemanticDiagnostics(),
			].filter(
				(diagnostic) => !diagnostic.file || isSource(diagnostic.file.fileName),
			);
			const actual = sourceDiagnostics(program(root, options), isSource);
			expect(text(actual)).toEqual(text(expected));
			expect(actual.length).toBeGreaterThan(0);
			if (global)
				expect(
					actual.some(
						(diagnostic) => !diagnostic.file && diagnostic.code === 2318,
					),
				).toBe(true);
		},
	);

	it("never type-checks a declaration file", async () => {
		const root = await project();
		const real = program(root, { strict: true, skipLibCheck: false });
		const asked: (string | undefined)[] = [];
		const recording: ts.Program = {
			...real,
			getSemanticDiagnostics(file) {
				asked.push(file?.fileName);
				return real.getSemanticDiagnostics(file);
			},
		};
		sourceDiagnostics(recording, isSourceOf(root));
		expect(asked.sort()).toEqual(
			["app.ts", "helper.ts", "test/app.test.ts"].map((file) =>
				join(root, file),
			),
		);
	});

	it("reports the same source errors through the engine, and none from declarations or tests", async () => {
		const root = await project({
			"tsconfig.json": JSON.stringify({
				compilerOptions: {
					target: "ES2022",
					module: "NodeNext",
					moduleResolution: "NodeNext",
					strict: true,
					types: [],
				},
			}),
		});
		const failure = createTypeScriptProjectCodegenEngine().generate(root);
		await expect(failure).rejects.toMatchObject({
			code: "HOBO_CODEGEN_SOURCE_PARSE",
		});
		const message = await failure.catch((error: Error) => error.message);
		expect(message).toContain(`${join(root, "app.ts")}:3:14 TS2322`);
		expect(message).toContain(`${join(root, "helper.ts")}:1:54 TS2339`);
		expect(message).not.toContain("node_modules");
		expect(message).not.toContain("local.d.ts");
		expect(message).not.toContain("app.test.ts");
	});

	it("parses an installed package's declarations once for every program", async () => {
		const root = await project();
		const declaration = join(root, "node_modules/pkg/index.d.ts");
		const parse = () =>
			overlayCompilerHost(baseOptions, new Map()).getSourceFile(
				declaration,
				ts.ScriptTarget.ES2022,
			);
		const first = parse();
		expect(first?.fileName).toBe(declaration);
		expect(parse()).toBe(first);
	});

	it("invalidates declarations when line endings or trailing spaces change source offsets", async () => {
		const root = await project();
		const path = join(root, "node_modules/pkg/index.d.ts");
		const cache = createDeclarationCache(1);
		const get = (text: string) =>
			cache.acquire(path, baseOptions, text, ts.ScriptTarget.ES2022);
		const initial = "// header\nexport declare const value: number;\n";
		const original = get(initial);
		expect(get(initial)).toBe(original);
		const changed = initial.replace("header\n", "header  \r\n");
		const updated = get(changed);
		expect(updated).not.toBe(original);
		expect(updated.text).toBe(changed);
		expect(original.text).toBe(initial);
		expect(get(initial).text).toBe(initial);
		expect(cache.size).toBe(1);
	});

	it("holds at most its limit of declarations, releasing the least recently used", async () => {
		const root = await project();
		const cache = createDeclarationCache(2);
		const parse = (name: string) =>
			overlayCompilerHost(baseOptions, new Map(), cache).getSourceFile(
				join(root, `node_modules/${name}/index.d.ts`),
				ts.ScriptTarget.ES2022,
			);
		const pkg = parse("pkg");
		const other = parse("other");
		expect(parse("pkg")).toBe(pkg);
		parse("third");
		expect(cache.size).toBe(2);
		expect(parse("pkg")).toBe(pkg);
		const reparsed = parse("other");
		expect(reparsed).not.toBe(other);
		expect(reparsed?.fileName).toBe(other?.fileName);
		expect(cache.size).toBe(2);
	});
});
