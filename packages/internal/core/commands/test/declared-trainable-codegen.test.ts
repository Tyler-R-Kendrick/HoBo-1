import {
	access,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	createProjectCodegenEngine,
	defaultCodegenLayout,
	runCodegen,
	writeFixtureProject,
} from "@hobo/codegen";
import { serializeTrainingArtifactProgram } from "@hobo/core";
import {
	applyTrainingArtifact,
	generateDeclaredRegistrations,
	isTrainable,
	listTrainables,
	resetTrainables,
	scanDeclaredTrainables,
	type Trainable,
} from "@hobo/runtime-core";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHoboCli } from "../src/index.js";

const AMBIENT = `
@trainable
export declare class Greeter {
  @intent("Greet a person by name")
  @returns("A greeting")
  greet(
    @description("Who to greet")
    name?: string,
  ): string;
}
`;

const DECORATED = `
@trainable
export class Todos {
  @intent("List all todos")
  list(): string[] {
    return [];
  }
}
`;

const MIXED = `
@trainable
export declare class Inbox {
  unread(): number;
}

@trainable
export class Outbox {
  pending(): number {
    return 0;
  }
}
`;

const DECORATED_OVERLOADS = `
@trainable
export class Router {
  route(path: string): string;
  route(path: string, method: string): string;
  route(path: string, method?: string): string {
    return method ?? path;
  }
}
`;

const AMBIENT_OVERLOADS = `
@trainable
export declare class Clock {
  now(): string;
  now(zone: string): string;
}
`;

const CLASS_BODY = '{\n  greet(): string {\n    return "hi";\n  }\n}';

const SCORE =
	'export function score(input: string): string {\n  "use training";\n  return input;\n}\n';

const NAMED_EVALUATIONS: readonly (readonly [
	string,
	(cls: string) => string,
])[] = [
	["a const binding", (cls) => `export const Greeter = ${cls};\n`],
	["a parenthesized binding", (cls) => `export let Greeter = (${cls});\n`],
	[
		"a binding through as, satisfies and !",
		(cls) => `export const Greeter = ((${cls}) as object satisfies object)!;\n`,
	],
	[
		"an assignment",
		(cls) => `export let Greeter: unknown;\nGreeter = ${cls};\n`,
	],
	[
		"a logical assignment",
		(cls) => `export let Greeter: unknown;\nGreeter ??= ${cls};\n`,
	],
	[
		"an object property",
		(cls) => `export const impls = { Greeter: ${cls} };\n`,
	],
	[
		"a string-keyed property",
		(cls) => `export const impls = { "Greeter": ${cls} };\n`,
	],
	[
		"a computed property key",
		(cls) => `export const impls = { ["Greeter"]: ${cls} };\n`,
	],
	[
		"a shorthand default in an assignment pattern",
		(cls) => `export let Greeter: unknown;\n({ Greeter = ${cls} } = {});\n`,
	],
	[
		"an array assignment default",
		(cls) => `export let Greeter: unknown;\n[Greeter = ${cls}] = [];\n`,
	],
	[
		"a static class field",
		(cls) => `export class Holder {\n  static Greeter = ${cls};\n}\n`,
	],
	[
		"an instance class field",
		(cls) => `export class Holder {\n  Greeter = ${cls};\n}\n`,
	],
	[
		"a computed class field key",
		(cls) => `export class Holder {\n  static ["Greeter"] = ${cls};\n}\n`,
	],
	[
		"an auto-accessor",
		(cls) => `export class Holder {\n  static accessor Greeter = ${cls};\n}\n`,
	],
	[
		"a destructuring default",
		(cls) =>
			`export const { Greeter = ${cls} } = {} as { Greeter?: unknown };\n`,
	],
	[
		"a renamed destructuring default",
		(cls) =>
			`export const { impl: Greeter = ${cls} } = {} as { impl?: unknown };\n`,
	],
	[
		"an array destructuring default",
		(cls) => `export const [Greeter = ${cls}] = [] as unknown[];\n`,
	],
	[
		"a parameter default",
		(cls) => `export function make(Greeter = ${cls}) {\n  return Greeter;\n}\n`,
	],
	[
		"an assignment to a parenthesized target",
		(cls) => `export let Greeter: unknown;\n(Greeter) = ${cls};\n`,
	],
];

const UNNAMED_PLACES: readonly (readonly [string, (cls: string) => string])[] =
	[
		["after a comma", (cls) => `export const Greeter = (0, ${cls});\n`],
		[
			"in a conditional",
			(cls) => `export const Greeter = Math.random() > 0.5 ? ${cls} : null;\n`,
		],
		[
			"assigned to a member",
			(cls) =>
				`export const holder: Record<string, unknown> = {};\nholder.Greeter = ${cls};\n`,
		],
		[
			"in a compound assignment",
			(cls) => `export let Greeter: unknown = "";\nGreeter += ${cls};\n`,
		],
	];

const NESTED_IN_MARKED: readonly (readonly [string, string])[] = [
	[
		"a static field of a @component class",
		`@component({ intent: "x" })\nexport class Service {\n  static Greeter = @trainable class ${CLASS_BODY};\n}\n`,
	],
	[
		"a class expression in a method of a @trainable class",
		`@trainable\nexport class Outer {\n  make() {\n    const Greeter = @trainable class ${CLASS_BODY};\n    return Greeter;\n  }\n}\n`,
	],
	[
		"a class declaration in a method of a @trainable class",
		`@trainable\nexport class Outer {\n  make() {\n    @trainable\n    class Greeter ${CLASS_BODY}\n    return Greeter;\n  }\n}\n`,
	],
];

describe("ambient @trainable classes in hobo stub", () => {
	let projectRoot: string;

	beforeEach(async () => {
		projectRoot = await mkdtemp(
			join(fileURLToPath(new URL(".", import.meta.url)), ".tmp-declared-"),
		);
		await writeFixtureProject(projectRoot);
		await writeFile(join(projectRoot, "src/greeter.ts"), AMBIENT);
		await writeFile(join(projectRoot, "src/todos.ts"), DECORATED);
	});

	afterEach(async () => {
		resetTrainables();
		await rm(projectRoot, { recursive: true, force: true });
	});

	it("writes defineGrounding registrations from @hobo/runtime-core and re-exports them", async () => {
		await runCodegen({ projectRoot, check: false });

		const declared = await readFile(
			join(projectRoot, "src/_generated/declared/Greeter.ts"),
			"utf8",
		);
		expect(declared).toContain(
			'import { defineGrounding } from "@hobo/runtime-core";',
		);
		expect(declared).toContain("export const greet = defineGrounding(");
		expect(declared).toContain('"ref": "decl://Greeter.greet"');

		const trainables = await readFile(
			join(projectRoot, "src/_generated/trainables.ts"),
			"utf8",
		);
		expect(trainables).toContain(
			'export { greet as greeterGreet } from "./declared/Greeter.js";',
		);
		await expect(
			access(join(projectRoot, "src/_generated/declared/Todos.ts")),
		).rejects.toThrow();
	});

	it("writes the module @hobo/runtime-core's generateDeclaredRegistrations writes for the class", async () => {
		await runCodegen({ projectRoot, check: false });
		const written = await readFile(
			join(projectRoot, "src/_generated/declared/Greeter.ts"),
			"utf8",
		);
		const [declared] = scanDeclaredTrainables(AMBIENT);
		expect(declared).toBeDefined();
		if (declared === undefined) return;
		expect(
			generateDeclaredRegistrations(declared, { file: "src/greeter.ts" }),
		).toBe(written);
	});

	it("compiles with declaration emit under the repository's base tsconfig", async () => {
		await runCodegen({ projectRoot, check: false });
		const base = fileURLToPath(
			new URL("../../../../../tsconfig.base.json", import.meta.url),
		);
		const config = ts.readConfigFile(base, ts.sys.readFile);
		const { options, errors } = ts.convertCompilerOptionsFromJson(
			config.config?.compilerOptions,
			join(base, ".."),
		);
		expect(errors).toEqual([]);
		const program = ts.createProgram(
			[join(projectRoot, "src/_generated/trainables.ts")],
			{
				...options,
				declaration: true,
				emitDeclarationOnly: true,
				rootDir: projectRoot,
				outDir: join(projectRoot, ".tsc-out"),
				types: [],
			},
		);
		const emitted = program.emit(undefined, () => undefined);
		const diagnostics = [
			...ts.getPreEmitDiagnostics(program),
			...emitted.diagnostics,
		].map((diagnostic) => {
			const where =
				diagnostic.file === undefined
					? ""
					: `${diagnostic.file.fileName.slice(projectRoot.length + 1)}: `;
			return `${where}TS${diagnostic.code} ${ts.flattenDiagnosticMessageText(diagnostic.messageText, " ")}`;
		});
		expect(diagnostics).toEqual([]);
	});

	it("hobo stub reports each ambient operation, and --check holds the tree", async () => {
		const result = await createHoboCli().run(["stub", "--json"], {
			cwd: projectRoot,
		});
		expect(result.exitCode).toBe(0);
		const envelope = JSON.parse(result.stdout);
		const declared = envelope.data.trainables.filter(
			(stub: { origin: string }) => stub.origin === "declared",
		);
		expect(declared).toEqual([
			{
				methodRef: "Greeter.greet",
				exportName: "greeterGreet",
				contractRef: "decl://Greeter.greet",
				origin: "declared",
			},
		]);
		expect(envelope.data.written).toContain(
			"src/_generated/declared/Greeter.ts",
		);

		const check = await createHoboCli().run(["stub", "--check", "--json"], {
			cwd: projectRoot,
		});
		expect(JSON.parse(check.stdout).ok).toBe(true);

		await rm(join(projectRoot, "src/greeter.ts"));
		const stale = await createHoboCli().run(["stub", "--check", "--json"], {
			cwd: projectRoot,
		});
		const drift = JSON.parse(stale.stdout);
		expect(drift.ok).toBe(false);
		expect(drift.data.detail.drift).toContainEqual(
			expect.objectContaining({
				path: "src/_generated/declared/Greeter.ts",
				status: "extra",
			}),
		);
	});

	it("importing the trainables module registers the operation with its declared shape", async () => {
		await runCodegen({ projectRoot, check: false });
		const mod = await importTrainables(projectRoot);

		expect(isTrainable(mod.greeterGreet)).toBe(true);
		expect(mod.trainableStubs.map((stub) => stub.methodRef)).toContain(
			"Greeter.greet",
		);
		const fact = listTrainables().find(
			(entry) => entry.methodRef === mod.greeterGreet.methodRef,
		);
		expect(fact?.contractRef).toBe("decl://Greeter.greet");
		expect(fact?.intent).toBe("Greet a person by name");
		expect(fact?.baseline).toBe("stub");

		await expect(mod.greeterGreet("Ada")).rejects.toThrow(
			/no contract examples or applied demos/,
		);
		applyTrainingArtifact(mod.greeterGreet.methodRef, {
			engineId: "hobo.training-engine/built-in-opto@0.1.0",
			engineVersion: "22.0.9",
			methodRef: mod.greeterGreet.methodRef,
			programJson: serializeTrainingArtifactProgram({
				instructions: "Greet warmly.",
				demos: [{ input: "Ada", output: "Hello, Ada!" }],
			}),
		});
		await expect(mod.greeterGreet("Ada")).resolves.toBe("Hello, Ada!");
	});

	it("writes registrations for the ambient class of a file that also holds a decorated one, and none for the decorated one", async () => {
		await writeFile(join(projectRoot, "src/mailbox.ts"), MIXED);
		await runCodegen({ projectRoot, check: false });

		await access(join(projectRoot, "src/_generated/declared/Inbox.ts"));
		await expect(
			access(join(projectRoot, "src/_generated/declared/Outbox.ts")),
		).rejects.toThrow();
		const trainables = await readFile(
			join(projectRoot, "src/_generated/trainables.ts"),
			"utf8",
		);
		expect(trainables).toContain(
			'export { unread as inboxUnread } from "./declared/Inbox.js";',
		);
		expect(trainables).not.toContain("Outbox");
	});

	it("writes registrations for an ambient class whose marker is spelled with an escape", async () => {
		await writeFile(
			join(projectRoot, "src/esc.ts"),
			"@\\u0074rainable\nexport declare class Esc {\n  run(): string;\n}\n",
		);
		await runCodegen({ projectRoot, check: false });
		const declared = await readFile(
			join(projectRoot, "src/_generated/declared/Esc.ts"),
			"utf8",
		);
		expect(declared).toContain("export const run = defineGrounding(");
	});

	it("leaves a decorated class with overloads alone, in its own file or beside an ambient class", async () => {
		await writeFile(join(projectRoot, "src/router.ts"), DECORATED_OVERLOADS);
		await writeFile(
			join(projectRoot, "src/mailbox.ts"),
			MIXED + DECORATED_OVERLOADS.replace("Router", "Relay"),
		);
		const result = await createHoboCli().run(["stub", "--json"], {
			cwd: projectRoot,
		});
		expect(result.exitCode, result.stdout).toBe(0);
		const methodRefs = JSON.parse(result.stdout).data.trainables.map(
			(stub: { methodRef: string }) => stub.methodRef,
		);
		expect(methodRefs).toContain("Inbox.unread");
		expect(methodRefs).not.toContain("Router.route");
		expect(methodRefs).not.toContain("Relay.route");
	});

	it("refuses an ambient class with overloads, also beside a decorated class", async () => {
		await writeFile(
			join(projectRoot, "src/clock.ts"),
			AMBIENT_OVERLOADS + DECORATED,
		);
		const result = await createHoboCli().run(["stub", "--json"], {
			cwd: projectRoot,
		});
		expect(result.exitCode).not.toBe(0);
		const envelope = JSON.parse(result.stdout);
		expect(envelope.code).toBe("HOBO_CODEGEN_SOURCE_PARSE");
		expect(envelope.message).toMatch(/src\/clock\.ts.*Clock\.now/);
	});

	it("refuses an ambient class that shares its name with a decorated class", async () => {
		await writeFile(
			join(projectRoot, "src/todos-declared.ts"),
			"@trainable\nexport declare class Todos {\n  list(): string[];\n}\n",
		);
		const result = await createHoboCli().run(["stub", "--json"], {
			cwd: projectRoot,
		});
		expect(result.exitCode).not.toBe(0);
		const envelope = JSON.parse(result.stdout);
		expect(envelope.code).toBe("HOBO_CODEGEN_SOURCE_PARSE");
		expect(envelope.message).toMatch(
			/Ambient @trainable class Todos in src\/todos-declared\.ts shares its name with the decorated @trainable class in src\/todos\.ts/,
		);
	});

	it("rebases a relative runtime module onto the declared module's directory", async () => {
		for (const [runtimeModule, fromDeclared] of [
			["./runtime.js", "../runtime.js"],
			["../lib/runtime.js", "../../lib/runtime.js"],
			[".", ".."],
			["..", "../.."],
			["@acme/runtime", "@acme/runtime"],
		] as const) {
			const base = defaultCodegenLayout();
			const engine = createProjectCodegenEngine({
				layout: { ...base, imports: { ...base.imports, runtimeModule } },
			});
			await runCodegen({ projectRoot, check: false }, { engine });
			const trainables = await readFile(
				join(projectRoot, "src/_generated/trainables.ts"),
				"utf8",
			);
			expect(trainables).toContain(
				`import { training } from "${runtimeModule}";`,
			);
			const declared = await readFile(
				join(projectRoot, "src/_generated/declared/Greeter.ts"),
				"utf8",
			);
			expect(declared, runtimeModule).toContain(
				`import { defineGrounding } from "${fromDeclared}";`,
			);
		}
	});

	it("refuses an ambient class named like a decorated class whose marker follows a comment ended by a lone CR", async () => {
		await writeFile(
			join(projectRoot, "src/greeter-impl.ts"),
			'@// x\rtrainable\nexport class Greeter {\n  greet(): string {\n    return "hi";\n  }\n}\n',
		);
		await expect(runCodegen({ projectRoot, check: false })).rejects.toThrow(
			"Ambient @trainable class Greeter in src/greeter.ts shares its name with the decorated @trainable class in src/greeter-impl.ts",
		);
	});

	it.each(NAMED_EVALUATIONS)(
		"refuses an ambient class named like a decorated class expression that %s names",
		async (_where, place) => {
			await writeFile(
				join(projectRoot, "src/greeter-impl.ts"),
				place(`@trainable class ${CLASS_BODY}`),
			);
			await expect(runCodegen({ projectRoot, check: false })).rejects.toThrow(
				"Ambient @trainable class Greeter in src/greeter.ts shares its name with the decorated @trainable class in src/greeter-impl.ts",
			);
		},
	);

	it.each(NAMED_EVALUATIONS)(
		"names a class expression by its own name when it has one, also where %s would name it",
		async (_where, place) => {
			await writeFile(
				join(projectRoot, "src/greeter-impl.ts"),
				place(`@trainable class Hello ${CLASS_BODY}`),
			);
			await runCodegen({ projectRoot, check: false });
			await access(join(projectRoot, "src/_generated/declared/Greeter.ts"));
		},
	);

	it.each(UNNAMED_PLACES)(
		"accepts an anonymous decorated class %s, which registers under no binding's name",
		async (_where, place) => {
			await writeFile(
				join(projectRoot, "src/greeter-impl.ts"),
				place(`@trainable class ${CLASS_BODY}`),
			);
			await runCodegen({ projectRoot, check: false });
			await access(join(projectRoot, "src/_generated/declared/Greeter.ts"));
		},
	);

	it.each(NESTED_IN_MARKED)(
		"refuses an ambient class named like a decorated class in %s",
		async (_where, source) => {
			await writeFile(join(projectRoot, "src/greeter-impl.ts"), source);
			await expect(runCodegen({ projectRoot, check: false })).rejects.toThrow(
				"Ambient @trainable class Greeter in src/greeter.ts shares its name with the decorated @trainable class in src/greeter-impl.ts",
			);
		},
	);

	it("refuses an ambient class named like a decorated class in a .cts file", async () => {
		await writeFile(
			join(projectRoot, "src/greeter-impl.cts"),
			`export const Greeter = @trainable class ${CLASS_BODY};\n`,
		);
		await expect(runCodegen({ projectRoot, check: false })).rejects.toThrow(
			"Ambient @trainable class Greeter in src/greeter.ts shares its name with the decorated @trainable class in src/greeter-impl.cts",
		);
	});

	it('imports a "use training" function from the file TypeScript emits for its source', async () => {
		for (const [source, emitted] of [
			["src/score.ts", "../score.js"],
			["src/score.tsx", "../score.js"],
			["src/score.mts", "../score.mjs"],
			["src/score.cts", "../score.cjs"],
		] as const) {
			await writeFile(join(projectRoot, source), SCORE);
			await runCodegen({ projectRoot, check: false });
			const trainables = await readFile(
				join(projectRoot, "src/_generated/trainables.ts"),
				"utf8",
			);
			expect(trainables, source).toContain(
				`import { score } from "${emitted}";`,
			);
			await rm(join(projectRoot, source));
		}
	});

	it("imports a .tsx source by the file the project's jsx option emits it to", async () => {
		const source = join(projectRoot, "src/score.tsx");
		const config = join(projectRoot, "tsconfig.json");
		const trainables = join(projectRoot, "src/_generated/trainables.ts");
		await writeFile(source, SCORE);
		const emittedByJsx: readonly (readonly [jsx: string, emitted: string])[] = [
			["preserve", "score.jsx"],
			["react-jsx", "score.js"],
			["react-native", "score.js"],
			["react", "score.js"],
		];
		for (const [jsx, emitted] of emittedByJsx) {
			await writeFile(config, JSON.stringify({ compilerOptions: { jsx } }));
			await runCodegen({ projectRoot, check: false });
			expect(await readFile(trainables, "utf8"), jsx).toContain(
				`import { score } from "../${emitted}";`,
			);
			const parsed = ts.getParsedCommandLineOfConfigFile(config, undefined, {
				...ts.sys,
				onUnRecoverableConfigFileDiagnostic: () => undefined,
			});
			expect(parsed, jsx).toBeDefined();
			if (parsed === undefined) return;
			expect(ts.getOutputFileNames(parsed, source, false), jsx).toEqual([
				join(projectRoot, "src", emitted),
			]);
			expect(
				ts.resolveModuleName(
					`../${emitted}`,
					trainables,
					parsed.options,
					ts.sys,
				).resolvedModule?.resolvedFileName,
				jsx,
			).toBe(source);
		}
	});

	it("reads jsx through the tsconfig's extends, and refuses a tsconfig it cannot read only for a .tsx source", async () => {
		const config = join(projectRoot, "tsconfig.json");
		const trainables = join(projectRoot, "src/_generated/trainables.ts");
		await writeFile(
			join(projectRoot, "tsconfig.base.json"),
			JSON.stringify({ compilerOptions: { jsx: "preserve" } }),
		);
		await writeFile(
			config,
			JSON.stringify({ extends: "./tsconfig.base.json" }),
		);
		await writeFile(join(projectRoot, "src/score.tsx"), SCORE);
		await runCodegen({ projectRoot, check: false });
		expect(await readFile(trainables, "utf8")).toContain(
			'import { score } from "../score.jsx";',
		);

		await writeFile(config, JSON.stringify({ extends: "./missing.json" }));
		await expect(runCodegen({ projectRoot, check: false })).rejects.toThrow(
			/^Cannot read tsconfig\.json, whose jsx option decides the file a \.tsx source is emitted to: TS\d+ .*missing\.json/,
		);

		await rm(join(projectRoot, "src/score.tsx"));
		await writeFile(join(projectRoot, "src/score.ts"), SCORE);
		await runCodegen({ projectRoot, check: false });
		expect(await readFile(trainables, "utf8")).toContain(
			'import { score } from "../score.js";',
		);
	});

	it("reads jsx past options the cli's TypeScript does not know or accept", async () => {
		const trainables = join(projectRoot, "src/_generated/trainables.ts");
		await writeFile(join(projectRoot, "src/score.tsx"), SCORE);
		for (const options of [
			{ target: "es2025" },
			{ lib: ["es2025"] },
			{ notAnOption: true },
		]) {
			await writeFile(
				join(projectRoot, "tsconfig.json"),
				JSON.stringify({ compilerOptions: { jsx: "preserve", ...options } }),
			);
			await runCodegen({ projectRoot, check: false });
			expect(
				await readFile(trainables, "utf8"),
				JSON.stringify(options),
			).toContain('import { score } from "../score.jsx";');
		}
	});

	it.each([
		[
			"a jsx value TypeScript does not accept",
			JSON.stringify({ compilerOptions: { jsx: "vue" } }),
			undefined,
			/TS6046 Argument for '--jsx' option must be/,
		],
		[
			"a jsx value of the wrong type",
			JSON.stringify({ compilerOptions: { jsx: 5 } }),
			undefined,
			/TS5024 Compiler option 'jsx' requires a value of type string/,
		],
		[
			"a syntax error",
			'{ "compilerOptions": { "jsx": "preserve" ',
			undefined,
			/TS1005 '}' expected/,
		],
		[
			"an extends it cannot read",
			JSON.stringify({ extends: "./base.json" }),
			null,
			/TS5083 Cannot read file '[^']*base\.json'/,
		],
		[
			"an extends it cannot find",
			JSON.stringify({ extends: "missing-config/tsconfig.json" }),
			undefined,
			/TS6053 File 'missing-config\/tsconfig\.json' not found/,
		],
		[
			"an extends with a syntax error",
			JSON.stringify({ extends: "./base.json" }),
			'{ "compilerOptions": { "jsx": "preserve" ',
			/TS1005 '}' expected/,
		],
	])("refuses a tsconfig with %s", async (_case, config, base, problem) => {
		await writeFile(join(projectRoot, "tsconfig.json"), config);
		if (base === null) await mkdir(join(projectRoot, "base.json"));
		else if (base !== undefined) {
			await writeFile(join(projectRoot, "base.json"), base);
		}
		await writeFile(join(projectRoot, "src/score.tsx"), SCORE);
		await expect(runCodegen({ projectRoot, check: false })).rejects.toThrow(
			problem,
		);
	});

	it("refuses two ambient classes of one name", async () => {
		await writeFile(join(projectRoot, "src/greeter-again.ts"), AMBIENT);
		const result = await createHoboCli().run(["stub", "--json"], {
			cwd: projectRoot,
		});
		expect(result.exitCode).not.toBe(0);
		const envelope = JSON.parse(result.stdout);
		expect(envelope.code).toBe("HOBO_CODEGEN_SOURCE_PARSE");
		expect(envelope.message).toMatch(
			/Greeter is declared in both src\/greeter-again\.ts and src\/greeter\.ts/,
		);
	});

	it("refuses two ambient classes whose names differ only in case", async () => {
		await writeFile(
			join(projectRoot, "src/foo-a.ts"),
			"@trainable\nexport declare class Foo {\n  a(): string;\n}\n",
		);
		await writeFile(
			join(projectRoot, "src/foo-b.ts"),
			"@trainable\nexport declare class FOO {\n  b(): string;\n}\n",
		);
		await expect(runCodegen({ projectRoot, check: false })).rejects.toThrow(
			/Ambient @trainable classes Foo \(src\/foo-a\.ts\) and FOO \(src\/foo-b\.ts\) differ only in case/,
		);
	});

	it("refuses an ambient class named like a Windows device", async () => {
		for (const name of ["Con", "NUL", "aux", "Com1", "LPT9", "CONIN$"]) {
			await writeFile(
				join(projectRoot, "src/device.ts"),
				`@trainable\nexport declare class ${name} {\n  run(): string;\n}\n`,
			);
			await expect(
				runCodegen({ projectRoot, check: false }),
				name,
			).rejects.toThrow(
				new RegExp(
					`Ambient @trainable class ${name.replace("$", "\\$")} in src/device\\.ts cannot have a registration module: Windows reserves the file name`,
				),
			);
		}
	});

	it("refuses an export name the trainables module already binds", async () => {
		for (const [className, method, exportName] of [
			["Trainable", "Stubs", "trainableStubs"],
			["$", "training", "training"],
		]) {
			await writeFile(
				join(projectRoot, "src/clash.ts"),
				`@trainable\nexport declare class ${className} {\n  ${method}(): string;\n}\n`,
			);
			await expect(
				runCodegen({ projectRoot, check: false }),
				exportName,
			).rejects.toThrow(
				`generates the export ${exportName}, which the trainables module already binds`,
			);
		}
	});

	it('refuses a "use training" function whose import the trainables module already binds', async () => {
		for (const name of ["training", "trainableStubs"]) {
			await writeFile(
				join(projectRoot, "src/clash.ts"),
				`export function ${name}(input: string): string {\n  "use training";\n  return input;\n}\n`,
			);
			await expect(
				runCodegen({ projectRoot, check: false }),
				name,
			).rejects.toThrow(
				`The "use training" function ${name} in src/clash.ts would be imported into the trainables module as ${name}, which`,
			);
		}
	});

	it('refuses two "use training" functions of one name', async () => {
		for (const file of ["src/a.ts", "src/b.ts"]) {
			await writeFile(
				join(projectRoot, file),
				'export function welcome(input: string): string {\n  "use training";\n  return input;\n}\n',
			);
		}
		await expect(runCodegen({ projectRoot, check: false })).rejects.toThrow(
			'The "use training" function welcome in src/b.ts would be imported into the trainables module as welcome, which the import of welcome from src/a.ts already binds',
		);
	});

	it("refuses two exports that camelCase alike once it drops _ and $", async () => {
		await writeFile(
			join(projectRoot, "src/a-b.ts"),
			"@trainable\nexport declare class A_b {\n  run(): string;\n}\n",
		);
		await writeFile(
			join(projectRoot, "src/ab.ts"),
			"@trainable\nexport declare class AB {\n  run(): string;\n}\n",
		);
		await expect(runCodegen({ projectRoot, check: false })).rejects.toThrow(
			"Trainables A_b.run and AB.run both generate the export aBRun",
		);
	});

	it("refuses an empty export name", async () => {
		await writeFile(
			join(projectRoot, "src/dollar.ts"),
			"@trainable\nexport declare class $ {\n  $(): string;\n}\n",
		);
		await expect(runCodegen({ projectRoot, check: false })).rejects.toThrow(
			'Trainable $.$ generates the export name "", which is not an identifier',
		);
	});

	it("refuses a method its registration module cannot declare", async () => {
		for (const method of ["delete", "default", "defineGrounding"]) {
			await writeFile(
				join(projectRoot, "src/store.ts"),
				`@trainable\nexport declare class Store {\n  ${method}(key: string): string;\n}\n`,
			);
			await expect(
				runCodegen({ projectRoot, check: false }),
				method,
			).rejects.toThrow(
				`Ambient @trainable class Store in src/store.ts has a method named ${method}, which declared/Store.ts cannot export as a const`,
			);
		}
	});

	it("refuses a class name that is not a plain ASCII identifier", async () => {
		await writeFile(
			join(projectRoot, "src/unicode.ts"),
			"@trainable\nexport declare class Ünï {\n  run(): string;\n}\n",
		);
		await expect(runCodegen({ projectRoot, check: false })).rejects.toThrow(
			"Ambient @trainable class Ünï in src/unicode.ts is not a plain ASCII identifier",
		);
	});

	it("refuses an ambient operation whose export name a bindle step already takes", async () => {
		await writeFile(
			join(projectRoot, "src/incident.ts"),
			"@trainable\nexport declare class Incident {\n  classify(id: string): string;\n}\n",
		);
		const result = await createHoboCli().run(["stub", "--json"], {
			cwd: projectRoot,
		});
		expect(result.exitCode).not.toBe(0);
		const envelope = JSON.parse(result.stdout);
		expect(envelope.code).toBe("HOBO_CODEGEN_SOURCE_PARSE");
		expect(envelope.message).toMatch(
			/both generate the export incidentClassify/,
		);
	});
});

async function importTrainables(projectRoot: string): Promise<{
	greeterGreet: Trainable<string, string>;
	trainableStubs: readonly { readonly methodRef: string }[];
}> {
	const moduleUrl = pathToFileURL(
		join(projectRoot, "src/_generated/trainables.ts"),
	).href;
	return (await import(moduleUrl)) as Awaited<
		ReturnType<typeof importTrainables>
	>;
}
