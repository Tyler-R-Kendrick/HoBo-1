import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { compileFixture } from "../../../../../test/setup/tsrs.js";
import {
	parseProjectName,
	parseTemplateId,
	scaffoldHoboProject,
	VALID_TEMPLATES,
	validateScaffoldProject,
} from "../src/index.js";

const expectedCreatedFiles = [
	".gitignore",
	"app.test.ts",
	"app.ts",
	"hobo.bindle.json",
	"package.json",
	"src/_generated/hobo.d.ts",
	"src/_generated/index.ts",
	"tsconfig.json",
];

async function withScratch<T>(
	callback: (cwd: string) => Promise<T>,
): Promise<T> {
	const dir = await mkdtemp(path.join(tmpdir(), "hobo-new-scaffold-"));
	try {
		return await callback(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

describe("hobo new scaffold", () => {
	it("rejects generated bindings that do not implement the required exports", async () => {
		await withScratch(async (cwd) => {
			const { projectDir } = await scaffoldHoboProject({
				cwd,
				name: parseProjectName("missing-bindings"),
				template: parseTemplateId("starter.cli.api"),
			});
			await writeFile(
				path.join(projectDir, "src/_generated/index.ts"),
				'const example = "export function createHobo() {}";\nexport function createTestRuntime() {}\nexport declare function createApiStore(): void;\n',
			);
			const report = await validateScaffoldProject(projectDir);
			expect(report.ok).toBe(false);
			if (!("violations" in report))
				throw new Error("expected contract violations");
			expect(report.violations).toEqual(
				expect.arrayContaining([
					"generated bindings must export createHobo",
					"generated bindings must export createApiStore",
				]),
			);
		});
	});

	it("accepts runnable generated bindings exported as arrow functions", async () => {
		await withScratch(async (cwd) => {
			const { projectDir } = await scaffoldHoboProject({
				cwd,
				name: parseProjectName("arrow-bindings"),
				template: parseTemplateId("starter.cli.api"),
			});
			const generatedPath = path.join(projectDir, "src/_generated/index.ts");
			const generated = await readFile(generatedPath, "utf8");
			const original =
				'export function createApiStore(): Store {\n\treturn createMemoryStore("api");\n}';
			expect(generated).toContain(original);
			await writeFile(
				generatedPath,
				generated.replace(
					original,
					'export const createApiStore = (): Store => createMemoryStore("api");',
				),
			);
			expect((await validateScaffoldProject(projectDir)).ok).toBe(true);
			assertGeneratedProjectRuns(projectDir);
			compileFixture(path.join(projectDir, "tsconfig.json"), true);
		});
	});

	it("creates all four templates as runnable SDK project stubs", {
		timeout: 120_000,
	}, async () => {
		await withScratch(async (cwd) => {
			expect(VALID_TEMPLATES).toEqual([
				"starter.cli.todo",
				"starter.cli.api",
				"starter.cli.agent",
				"starter.cli.fullstack",
			]);

			for (const template of VALID_TEMPLATES) {
				const { projectDir, createdFiles } = await scaffoldHoboProject({
					cwd,
					name: parseProjectName(`sample-${template}`),
					template,
				});

				expect(createdFiles).toEqual(expectedCreatedFiles);

				const report = await validateScaffoldProject(projectDir);
				expect(report.ok).toBe(true);
				expect(report.template).toBe(template);
				assertGeneratedProjectRuns(projectDir);
				compileFixture(path.join(projectDir, "tsconfig.json"), true);
			}
		});
	});
});
function subprocessReport(
	label: string,
	result: { readonly stdout?: string; readonly stderr?: string },
): string {
	const parts = [result.stdout, result.stderr]
		.map((part) => (part ?? "").trim())
		.filter((part) => part.length > 0);
	return parts.length === 0
		? `${label} failed and produced no output`
		: `${label} failed:\n${parts.join("\n")}`;
}

function assertGeneratedProjectRuns(projectDir: string) {
	const result = spawnSync(
		process.execPath,
		["--experimental-strip-types", "--test", "app.test.ts"],
		{
			cwd: projectDir,
			encoding: "utf8",
			shell: false,
		},
	);

	expect(
		result.status,
		subprocessReport("generated project tests", result),
	).toBe(0);
}
