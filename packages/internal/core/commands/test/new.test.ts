import {
	mkdir,
	mkdtemp,
	readFile,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { runHobo, validateScaffoldProject } from "../src/index.js";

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

async function assertFile(root: string, relativePath: string) {
	const info = await stat(path.join(root, relativePath));
	expect(info.isFile()).toBe(true);
}

describe("hobo new scaffold", () => {
	it("scaffolds an api project through the CLI shell and stays offline", async () => {
		await withScratch(async (cwd) => {
			const result = await runHobo(
				["new", "snapshop", "-t", "starter.cli.api", "--json"],
				{
					cwd,
				},
			);

			expect(result.exitCode).toBe(0);
			expect(result.stderr).toBe("");

			// SAFETY: `const envelope = JSON.parse(result.stdout) as {` is required at this I/O or test boundary.
			const envelope: {
				ok: boolean;
				verb: string;
				data: {
					name: string;
					template: string;
					offline: boolean;
					nextSteps: string[];
					createdFiles: string[];
				};
			} = JSON.parse(result.stdout);
			expect(envelope.ok).toBe(true);
			expect(envelope.verb).toBe("new");
			expect(envelope.data.name).toBe("snapshop");
			expect(envelope.data.template).toBe("starter.cli.api");
			expect(envelope.data.offline).toBe(true);
			expect(envelope.data.nextSteps).toEqual([
				"cd snapshop",
				"npm install",
				"npm run typecheck",
				"npm test",
				"hobo dev",
			]);
			expect(envelope.data.createdFiles).toEqual(expectedCreatedFiles);

			const projectDir = path.join(cwd, "snapshop");
			for (const relativePath of expectedCreatedFiles) {
				await assertFile(projectDir, relativePath);
			}

			const report = await validateScaffoldProject(projectDir);
			expect(report.ok).toBe(true);
		});
	});

	it("prints exact next steps for human output", async () => {
		await withScratch(async (cwd) => {
			const result = await runHobo(["new", "snapshop", "--template", "todo"], {
				cwd,
			});

			expect(result.exitCode).toBe(0);
			expect(result.stderr).toBe("");
			expect(result.stdout).toMatch(/Created HoBo project snapshop/);
			const metadata = JSON.parse(
				await readFile(path.join(cwd, "snapshop/hobo.bindle.json"), "utf8"),
			);
			expect(metadata.template).toBe("starter.cli.todo");
			expect(metadata.resources[0].name).toBe("todoStore");
			expect(result.stdout).toMatch(
				/cd snapshop\nnpm install\nnpm run typecheck\nnpm test\nhobo dev/,
			);
		});
	});

	it("fails safely when the destination is populated and --force is absent", async () => {
		await withScratch(async (cwd) => {
			const projectDir = path.join(cwd, "snapshop");
			await mkdir(projectDir);
			await writeFile(
				path.join(projectDir, "README.md"),
				"existing human work\n",
			);

			const result = await runHobo(["new", "snapshop", "-t", "api"], { cwd });

			expect(result.exitCode).toBe(2);
			expect(result.stdout).toBe("");
			expect(result.stderr).toMatch(/already exists and is not empty/);
			expect(await readFile(path.join(projectDir, "README.md"), "utf8")).toBe(
				"existing human work\n",
			);
			await expect(
				stat(path.join(projectDir, "package.json")),
			).rejects.toThrow();
		});
	});

	it("emits JSON failure envelope with remediation for non-empty destination", async () => {
		await withScratch(async (cwd) => {
			const projectDir = path.join(cwd, "snapshop");
			await mkdir(projectDir);
			await writeFile(path.join(projectDir, "README.md"), "existing\n");

			const result = await runHobo(
				["new", "snapshop", "-t", "starter.cli.api", "--json"],
				{
					cwd,
				},
			);
			expect(result.exitCode).toBe(2);
			expect(result.stderr).toBe("");

			// SAFETY: `const envelope = JSON.parse(result.stdout) as {` is required at this I/O or test boundary.
			const envelope: {
				ok: boolean;
				code: string;
				remediation: string[];
			} = JSON.parse(result.stdout);
			expect(envelope.ok).toBe(false);
			expect(envelope.code).toMatch(/^HOBO_/);
			expect(envelope.remediation.length).toBeGreaterThanOrEqual(1);
		});
	});

	it("rejects invalid templates and unsafe project names without silently defaulting", async () => {
		await withScratch(async (cwd) => {
			const invalidTemplate = await runHobo(["new", "snapshop", "-t", "nope"], {
				cwd,
			});
			expect(invalidTemplate.exitCode).toBe(2);
			expect(invalidTemplate.stdout).toBe("");
			expect(invalidTemplate.stderr).toMatch(
				/Unknown or ambiguous starter "nope"/,
			);

			for (const name of [
				"../snapshop",
				"snap/shop",
				"snap\\shop",
				"CON",
				"aux",
				"snap:shop",
				"",
			]) {
				const invalidName = await runHobo(["new", name, "-t", "api"], { cwd });
				expect(invalidName.exitCode).toBe(2);
				expect(invalidName.stdout).toBe("");
				expect(invalidName.stderr).toMatch(/Invalid project name/);
			}
		});
	});

	it("can scaffold inside an existing git repo with --force without clobbering unrelated files", async () => {
		await withScratch(async (cwd) => {
			const projectDir = path.join(cwd, "snapshop");
			await mkdir(path.join(projectDir, ".git"), { recursive: true });
			await writeFile(path.join(projectDir, "README.md"), "do not touch\n");
			await writeFile(path.join(projectDir, ".gitignore"), "coverage/\n");
			await writeFile(
				path.join(projectDir, ".git", "HEAD"),
				"ref: refs/heads/main\n",
			);

			const result = await runHobo(
				["new", "snapshop", "-t", "fullstack", "--force", "--json"],
				{
					cwd,
				},
			);

			expect(result.exitCode).toBe(0);
			expect(result.stderr).toBe("");
			expect(await readFile(path.join(projectDir, "README.md"), "utf8")).toBe(
				"do not touch\n",
			);
			expect(
				await readFile(path.join(projectDir, ".git", "HEAD"), "utf8"),
			).toBe("ref: refs/heads/main\n");
			expect(await readFile(path.join(projectDir, ".gitignore"), "utf8")).toBe(
				"coverage/\n.hobo/\n.hobo-codegen.lock\n.hobo-codegen.lock-*\n.hobo-codegen-*\nnode_modules/\ndist/\n",
			);

			// SAFETY: `const envelope = JSON.parse(result.stdout) as {` is required at this I/O or test boundary.
			const envelope: {
				data: { createdFiles: string[] };
			} = JSON.parse(result.stdout);
			expect(envelope.data.createdFiles).toEqual(expectedCreatedFiles);
			await assertFile(projectDir, "package.json");
		});
	});
});
