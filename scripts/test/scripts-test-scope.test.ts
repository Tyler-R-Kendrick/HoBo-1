import assert from "node:assert/strict";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { planScriptsTestScope } from "../ci/scripts-test-scope.mts";

describe("scripts-test-scope", () => {
	const dirs: string[] = [];
	after(() => {
		for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	});

	function createRepo(): string {
		const root = mkdtempSync(join(tmpdir(), "hobo-scripts-scope-"));
		dirs.push(root);
		mkdirSync(join(root, "scripts", "ci"), { recursive: true });
		mkdirSync(join(root, "scripts", "test"), { recursive: true });
		writeFileSync(join(root, "scripts/ci/a.mts"), "export const a = 1;\n");
		writeFileSync(join(root, "scripts/ci/b.mts"), "export const b = 2;\n");
		writeFileSync(
			join(root, "scripts/test/a.test.ts"),
			'import { a } from "../ci/a.mts";\nconsole.log(a);\n',
		);
		writeFileSync(
			join(root, "scripts/test/b.test.ts"),
			'import { b } from "../ci/b.mts";\nconsole.log(b);\n',
		);
		return root;
	}

	it("marks scripts tests unneeded for isolated package changes", () => {
		const root = createRepo();
		const plan = planScriptsTestScope(
			["packages/core/kernel/src/index.ts", "docs/readme.md"],
			root,
		);
		assert.equal(plan.needed, false);
		assert.deepEqual(plan.files, []);
		assert.deepEqual(plan.shards, []);
	});

	it("scopes directly and sizes shards to one when a single script changes", () => {
		const root = createRepo();
		const plan = planScriptsTestScope(["scripts/ci/a.mts"], root, 4);
		assert.equal(plan.needed, true);
		assert.deepEqual(plan.files, ["scripts/test/a.test.ts"]);
		assert.deepEqual(plan.shards, [0]);
	});

	it("widens to all tests and full shard count on workflow edits", () => {
		const root = createRepo();
		for (let i = 0; i < 35; i += 1) {
			writeFileSync(
				join(root, `scripts/test/extra-${String(i).padStart(2, "0")}.test.ts`),
				'import { a } from "../ci/a.mts";\nconsole.log(a);\n',
			);
		}
		const plan = planScriptsTestScope(
			[".github/workflows/hobo-ci.yml"],
			root,
			4,
		);
		assert.equal(plan.needed, true);
		assert.deepEqual(plan.shards, [0, 1, 2, 3]);
		assert.equal(plan.files.length, 37);
	});

	it("imports node builtins only so it runs on ubuntu-slim without install", () => {
		const source = readFileSync("scripts/ci/scripts-test-scope.mts", "utf8");
		const specifiers = [...source.matchAll(/from "([^"]+)"/gu)].map(
			(match) => match[1],
		);
		assert.ok(specifiers.length > 0);
		for (const specifier of specifiers) {
			assert.match(specifier ?? "", /^node:/u);
		}
	});
});
