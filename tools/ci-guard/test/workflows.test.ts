import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { loadLaneFiles, loadWorkflowFiles } from "../src/workflows.js";

async function workflowDir(files: Record<string, string>) {
	const dir = await mkdtemp(path.join(tmpdir(), "hobo-workflows-"));
	for (const [name, content] of Object.entries(files))
		await writeFile(path.join(dir, name), content);
	return dir;
}

describe("loadWorkflowFiles", () => {
	it("returns name, absolute path and content for each workflow", async () => {
		const dir = await workflowDir({ "ci.yml": "name: CI\n" });
		const [file] = await loadWorkflowFiles(dir);
		expect(file?.name).toBe("ci.yml");
		expect(file?.path).toBe(path.join(dir, "ci.yml"));
		expect(file?.content).toBe("name: CI\n");
	});

	it("accepts both .yml and .yaml, in either case", async () => {
		const dir = await workflowDir({
			"a.yml": "a",
			"b.yaml": "b",
			"c.YML": "c",
			"d.YAML": "d",
		});
		expect((await loadWorkflowFiles(dir)).map((f) => f.name)).toEqual([
			"a.yml",
			"b.yaml",
			"c.YML",
			"d.YAML",
		]);
	});

	it("ignores files that are not YAML", async () => {
		const dir = await workflowDir({
			"ci.yml": "yes",
			"README.md": "no",
			"config.json": "no",
			yml: "no",
			"notes.yml.bak": "no",
		});
		expect((await loadWorkflowFiles(dir)).map((f) => f.name)).toEqual([
			"ci.yml",
		]);
	});

	it("ignores directories, even ones named like a workflow", async () => {
		const dir = await workflowDir({ "real.yml": "yes" });
		await mkdir(path.join(dir, "nested.yml"));
		expect((await loadWorkflowFiles(dir)).map((f) => f.name)).toEqual([
			"real.yml",
		]);
	});

	it("returns a stable, sorted order regardless of creation order", async () => {
		const dir = await workflowDir({ "z.yml": "z", "a.yml": "a", "m.yml": "m" });
		expect((await loadWorkflowFiles(dir)).map((f) => f.name)).toEqual([
			"a.yml",
			"m.yml",
			"z.yml",
		]);
	});

	it("returns an empty list for a directory with no workflows", async () => {
		expect(await loadWorkflowFiles(await workflowDir({}))).toEqual([]);
	});

	it("rejects rather than silently returning nothing for a missing directory", async () => {
		const dir = await workflowDir({});
		await expect(
			loadWorkflowFiles(path.join(dir, "does-not-exist")),
		).rejects.toThrow();
	});
});

describe("loadLaneFiles", () => {
	it("returns each lane script and definition under the lanes/ prefix", async () => {
		const dir = await workflowDir({
			"b.sh": "b",
			"a.json": "{}",
			"a.scope.sh": "s",
			"README.md": "no",
		});
		await mkdir(path.join(dir, "lib"));
		const files = await loadLaneFiles(dir);
		expect(files.map((f) => f.name)).toEqual([
			"lanes/a.json",
			"lanes/a.scope.sh",
			"lanes/b.sh",
		]);
		expect(files[0]?.path).toBe(path.join(dir, "a.json"));
		expect(files[0]?.content).toBe("{}");
	});
});
