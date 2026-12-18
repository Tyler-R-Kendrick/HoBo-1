import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";

import { workingTreeContentIds } from "../lib/lint-cache.mts";
import {
	buildImportGraph,
	dependencyIndex,
	dependencyKeys,
	dependents,
	importSpecifiers,
} from "../lib/lint-graph.mts";

const scratch: string[] = [];
after(() => {
	for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

const fixtureEnv = {
	...process.env,
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_AUTHOR_NAME: "fixture",
	GIT_AUTHOR_EMAIL: "fixture@example.invalid",
	GIT_COMMITTER_NAME: "fixture",
	GIT_COMMITTER_EMAIL: "fixture@example.invalid",
};

function git(cwd: string, args: string[]) {
	const result = spawnSync("git", args, {
		cwd,
		encoding: "utf8",
		env: fixtureEnv,
	});
	assert.equal(result.status, 0, result.stderr);
}

function write(root: string, file: string, text: string) {
	mkdirSync(dirname(join(root, file)), { recursive: true });
	writeFileSync(join(root, file), text);
}

function repo(): string {
	const root = mkdtempSync(join(tmpdir(), "hobo-lint-graph-"));
	scratch.push(root);
	git(root, ["init", "--quiet"]);
	write(root, "package.json", '{ "name": "fixture-root" }\n');
	write(root, "pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
	write(
		root,
		"packages/lib/package.json",
		'{ "name": "@fixture/lib", "exports": { ".": "./dist/index.js", "./extra": { "types": "./dist/more/extra.d.ts" } } }\n',
	);
	write(
		root,
		"packages/lib/src/index.ts",
		'export { value } from "./value.ts";\n',
	);
	write(root, "packages/lib/src/value.ts", "export const value = 1;\n");
	write(root, "packages/lib/src/more/extra.ts", "export const extra = 2;\n");
	write(root, "packages/lib/src/unused.ts", "export const unused = 3;\n");
	write(root, "apps/app/package.json", '{ "name": "@fixture/app" }\n');
	write(
		root,
		"apps/app/src/main.ts",
		'import { value } from "@fixture/lib";\nimport { helper } from "./helper.js";\nexport const main = value + helper;\n',
	);
	write(
		root,
		"apps/app/src/helper.ts",
		'import "./main.ts";\nexport const helper = 1;\n',
	);
	write(
		root,
		"apps/app/src/extra-user.ts",
		'import { extra } from "@fixture/lib/extra";\nexport const doubled = extra * 2;\n',
	);
	write(root, "apps/app/src/leaf.ts", "export const leaf = 1;\n");
	git(root, ["add", "."]);
	git(root, ["commit", "--quiet", "--no-verify", "-m", "base"]);
	return root;
}

async function keysOf(root: string) {
	const contentIds = await workingTreeContentIds(root);
	return dependencyKeys(
		buildImportGraph(root, contentIds, undefined),
		contentIds,
	);
}

describe("import specifiers", () => {
	it("reads static, side-effect, re-export, dynamic and require imports", () => {
		const source = [
			'import type { A } from "./types.ts";',
			"import {",
			"\tb,",
			'} from "@scope/pkg/sub";',
			'import "./side-effect.css";',
			'export * from "./again.ts";',
			'const lazy = await import("./lazy.ts");',
			'const cjs = require("node:fs");',
		].join("\n");
		assert.deepEqual(importSpecifiers(source), [
			"./again.ts",
			"./lazy.ts",
			"./side-effect.css",
			"./types.ts",
			"@scope/pkg/sub",
			"node:fs",
		]);
	});

	it("ignores text that cannot be a module specifier", () => {
		assert.deepEqual(
			importSpecifiers('const message = `import x from ", "`;\n'),
			[],
		);
	});
});

describe("dependency keys", () => {
	it("changes an importer's key when anything it reaches changes, and nothing else", async () => {
		const root = repo();
		const before = await keysOf(root);
		write(root, "packages/lib/src/value.ts", "export const value = 2;\n");
		const after = await keysOf(root);
		for (const file of [
			"packages/lib/src/value.ts",
			"packages/lib/src/index.ts",
			"apps/app/src/main.ts",
			"apps/app/src/helper.ts",
		]) {
			assert.notEqual(after.get(file), before.get(file), file);
		}
		for (const file of [
			"apps/app/src/leaf.ts",
			"apps/app/src/extra-user.ts",
			"packages/lib/src/unused.ts",
		]) {
			assert.equal(after.get(file), before.get(file), file);
		}
	});

	it("resolves workspace subpaths through the export map to source", async () => {
		const root = repo();
		const before = await keysOf(root);
		write(root, "packages/lib/src/more/extra.ts", "export const extra = 5;\n");
		const after = await keysOf(root);
		assert.notEqual(
			after.get("apps/app/src/extra-user.ts"),
			before.get("apps/app/src/extra-user.ts"),
		);
		assert.equal(
			after.get("apps/app/src/main.ts"),
			before.get("apps/app/src/main.ts"),
		);
	});

	it("changes an importer's key when its import target is deleted", async () => {
		const root = repo();
		const before = await keysOf(root);
		rmSync(join(root, "apps/app/src/helper.ts"));
		const after = await keysOf(root);
		assert.notEqual(
			after.get("apps/app/src/main.ts"),
			before.get("apps/app/src/main.ts"),
		);
	});

	it("reuses keys from the cache when no file changed", async () => {
		const root = repo();
		const cacheDir = join(root, "cache");
		const contentIds = await workingTreeContentIds(root);
		const first = dependencyIndex(root, contentIds, cacheDir);
		const second = dependencyIndex(root, contentIds, cacheDir);
		assert.deepEqual([...second.keys], [...first.keys]);
	});
});

describe("dependents", () => {
	it("returns the changed files and everything that reaches them", async () => {
		const root = repo();
		const contentIds = await workingTreeContentIds(root);
		const graph = buildImportGraph(root, contentIds, undefined);
		assert.deepEqual(
			[...dependents(graph, ["packages/lib/src/value.ts"])].sort(),
			[
				"apps/app/src/helper.ts",
				"apps/app/src/main.ts",
				"packages/lib/src/index.ts",
				"packages/lib/src/value.ts",
			],
		);
		assert.deepEqual(
			[...dependents(graph, ["apps/app/src/leaf.ts"])],
			["apps/app/src/leaf.ts"],
		);
	});

	it("includes the importers of a deleted file", async () => {
		const root = repo();
		rmSync(join(root, "apps/app/src/helper.ts"));
		const contentIds = await workingTreeContentIds(root);
		const graph = buildImportGraph(root, contentIds, undefined);
		assert.equal(
			dependents(graph, ["apps/app/src/helper.ts"]).has("apps/app/src/main.ts"),
			true,
		);
	});
});
