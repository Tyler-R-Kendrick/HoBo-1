import {
	mkdir,
	mkdtemp,
	readFile,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { writeFixtureProject } from "../src/fixture.js";
import { runCodegen } from "../src/run-codegen.js";
import { scannedSources } from "../src/source-files.js";
import { defaultCodegenLayout } from "../src/types.js";

const compilerOptions: ts.CompilerOptions = {
	noEmit: true,
	strict: true,
	types: ["node"],
	module: ts.ModuleKind.NodeNext,
	moduleResolution: ts.ModuleResolutionKind.NodeNext,
	target: ts.ScriptTarget.ES2022,
};

const dependencySources = new Map<string, ts.SourceFile>();

function generatedDiagnostics(
	projectRoot: string,
	files: readonly string[],
): string[] {
	const host = ts.createCompilerHost(compilerOptions);
	const read = host.getSourceFile.bind(host);
	host.getSourceFile = (fileName, language, onError, shouldCreate) => {
		if (fileName.startsWith(projectRoot))
			return read(fileName, language, onError, shouldCreate);
		const cached = dependencySources.get(fileName);
		if (cached) return cached;
		const parsed = read(fileName, language, onError, shouldCreate);
		if (parsed) dependencySources.set(fileName, parsed);
		return parsed;
	};
	const program = ts.createProgram(files, compilerOptions, host);
	return files.flatMap((file) => {
		const source = program.getSourceFile(file);
		if (!source) throw new Error(`${file} is not in the program`);
		return ts
			.getPreEmitDiagnostics(program, source)
			.map((diagnostic) =>
				ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
			);
	});
}

describe("generated app declarations compile", () => {
	let projects = "";
	beforeAll(async () => {
		projects = await mkdtemp(join(tmpdir(), "hobo-codegen-compile-"));
		const repo = fileURLToPath(new URL("../../../../../", import.meta.url));
		await mkdir(join(projects, "node_modules/@hobo"), { recursive: true });
		for (const [name, path] of [
			["core", "packages/internal/core/kernel"],
			["runtime-core", "packages/internal/runtime/core"],
		] as const)
			await symlink(
				join(repo, path),
				join(projects, "node_modules/@hobo", name),
				"dir",
			);
		await symlink(
			join(repo, "node_modules/@types"),
			join(projects, "node_modules/@types"),
			"dir",
		);
		await import("ts-autocode-training");
		const dependencies = join(projects, "dependencies.ts");
		await writeFile(
			dependencies,
			[
				'import type * as core from "@hobo/core";',
				'import type * as runtime from "@hobo/runtime-core";',
				"export type Dependencies = [typeof core, typeof runtime];",
				"",
			].join("\n"),
		);
		expect(generatedDiagnostics(projects, [dependencies])).toEqual([]);
	});
	afterAll(async () => {
		if (projects) await rm(projects, { recursive: true, force: true });
	});
	it.each([
		{ complex: false, empty: false },
		{ complex: true, empty: false },
		{ complex: false, empty: true },
	])(
		"writes, compiles and drift-checks complex=$complex",
		async ({ complex, empty }) => {
			const root = await mkdtemp(join(projects, "project-"));
			try {
				await writeFixtureProject(root);
				await writeFile(join(root, "package.json"), '{"type":"module"}');
				if (complex) {
					await writeFile(
						join(root, ".hobo/sources/zod/resources.json"),
						JSON.stringify({
							$defs: {
								Address: {
									type: "object",
									fields: {
										city: { type: "string" },
										tags: { type: "array", items: { type: "string" } },
									},
								},
							},
							resources: {
								"order-line": {
									fields: {
										"display-name": { type: "string" },
										address: { $ref: "#/$defs/Address" },
										forbidden: { type: "never", optional: true },
										'quote"key': { type: "boolean" },
									},
								},
								ticket: { fields: { id: { type: "string" } } },
							},
						}),
					);
					await writeFile(
						join(root, "hobo.bindle.json"),
						JSON.stringify({
							bindles: [
								{
									name: 'sales"app',
									provider: 'custom"provider',
									resources: ["order-line"],
									workflows: ['order"sync'],
									with: { "deployment-region": ["eu", "us"] },
								},
								{
									name: "support",
									provider: "camp",
									resources: ["ticket"],
									workflows: ["ticket.triage"],
								},
							],
						}),
					);
				}
				if (empty)
					await writeFile(
						join(root, "hobo.bindle.json"),
						JSON.stringify({ bindles: [] }),
					);
				const written = await runCodegen({ projectRoot: root, check: false });
				const declarations = written.written
					.filter((path) => path.endsWith(".ts"))
					.map((path) => join(root, path));
				expect(generatedDiagnostics(root, declarations)).toEqual([]);
				await expect(
					runCodegen({ projectRoot: root, check: true }),
				).resolves.toMatchObject({ mode: "check" });
				const bindingPath = join(root, "src/_generated/bindings.d.ts");
				const first = await readFile(bindingPath, "utf8");
				await runCodegen({ projectRoot: root, check: false });
				expect(await readFile(bindingPath, "utf8")).toBe(first);
				await writeFile(bindingPath, "stale");
				await expect(
					runCodegen({ projectRoot: root, check: true }),
				).rejects.toMatchObject({ code: "HOBO_CODEGEN_DRIFT" });
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);
	it("does not exclude authored directories sharing a generated-root prefix", async () => {
		const root = await mkdtemp(join(tmpdir(), "hobo-codegen-scan-"));
		try {
			await mkdir(join(root, "src/_generated-helper"), { recursive: true });
			await mkdir(join(root, "src/_generated"), { recursive: true });
			const authored = join(root, "src/_generated-helper/handler.ts");
			await writeFile(authored, "export const helper = 1;");
			await writeFile(
				join(root, "src/_generated/ignored.ts"),
				"export const generated = 1;",
			);
			expect(await scannedSources(root, defaultCodegenLayout())).toEqual([
				authored,
			]);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
	it.each([
		{ names: ["123"] },
		{ names: ["resource-name"] },
		{ names: ["order-line", "order_line"] },
		{ names: ["record"] },
		{ names: ["promise"] },
		{ names: ["array"] },
		{ names: ["map"] },
		{ names: ["event-store"] },
		{ names: ["generated-json"] },
		{ names: ["provider-with-options"] },
	])(
		"refuses invalid or colliding resource type names: $names",
		async ({ names }) => {
			const root = await mkdtemp(join(tmpdir(), "hobo-codegen-names-"));
			try {
				await writeFixtureProject(root);
				await writeFile(
					join(root, ".hobo/sources/zod/resources.json"),
					JSON.stringify({
						resources: Object.fromEntries(
							names.map((name) => [
								name,
								{ fields: { id: { type: "string" } } },
							]),
						),
					}),
				);
				await expect(
					runCodegen({ projectRoot: root, check: false }),
				).rejects.toMatchObject({ code: "HOBO_CODEGEN_SOURCE_PARSE" });
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);
	it.each([
		{ definition: { $ref: "#/$defs/missing" } },
		{
			definition: {
				type: "object",
				fields: { child: { $ref: "missing", optional: true } },
			},
		},
	])(
		"rejects dangling definition graphs before writing output: $definition",
		async ({ definition }) => {
			const root = await mkdtemp(join(tmpdir(), "hobo-codegen-refs-"));
			try {
				await writeFixtureProject(root);
				await writeFile(
					join(root, ".hobo/sources/zod/resources.json"),
					JSON.stringify({
						$defs: { Unused: definition },
						resources: { order: { fields: { id: "string" } } },
					}),
				);
				await expect(
					runCodegen({ projectRoot: root, check: false }),
				).rejects.toMatchObject({ code: "HOBO_CODEGEN_SOURCE_PARSE" });
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);
});
