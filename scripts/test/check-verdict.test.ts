import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { z } from "zod";

import {
	replayOrRun,
	storedVerdict,
	treeDigest,
} from "../lib/check-verdict.mts";
import { moduleFactsCache } from "../lib/module-facts-cache.mts";
import { readModule } from "../lib/test-import-specifiers.mts";

const scratch: string[] = [];
after(() => {
	for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

Object.assign(process.env, {
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_AUTHOR_NAME: "fixture",
	GIT_AUTHOR_EMAIL: "fixture@example.invalid",
	GIT_COMMITTER_NAME: "fixture",
	GIT_COMMITTER_EMAIL: "fixture@example.invalid",
});

function git(cwd: string, args: string[]): void {
	const result = spawnSync("git", args, { cwd, encoding: "utf8" });
	assert.equal(result.status, 0, result.stderr);
}

function repository(): string {
	const root = mkdtempSync(join(tmpdir(), "hobo-check-verdict-"));
	scratch.push(root);
	git(root, ["init", "-q"]);
	writeFileSync(join(root, "a.ts"), "export const a = 1;\n");
	writeFileSync(join(root, "tool.json"), '{"version":"1"}\n');
	git(root, ["add", "-A"]);
	git(root, ["commit", "-qm", "fixture"]);
	return root;
}

function counter(root: string, keyParts: readonly string[] = []) {
	let runs = 0;
	return {
		get runs() {
			return runs;
		},
		replay: () =>
			replayOrRun(root, "fixture", ["tool.json"], keyParts, z.number(), () => {
				runs += 1;
				return Promise.resolve(runs);
			}),
	};
}

describe("check verdict replay", () => {
	it("replays an unchanged tree and reruns when any input changes", async () => {
		const root = repository();
		const check = counter(root);
		assert.equal(await check.replay(), 1);
		assert.equal(await check.replay(), 1);
		writeFileSync(join(root, "a.ts"), "export const a = 2;\n");
		assert.equal(await check.replay(), 2);
		writeFileSync(join(root, "b.ts"), "export const b = 1;\n");
		assert.equal(await check.replay(), 3);
		writeFileSync(join(root, "tool.json"), '{"version":"2"}\n');
		assert.equal(await check.replay(), 4);
		assert.equal(check.runs, 4);
	});

	it("looks up the verdict replay stored for the same tree", async () => {
		const root = repository();
		const lookup = async () =>
			storedVerdict(
				root,
				"fixture",
				["tool.json"],
				[],
				z.number(),
				await treeDigest(root),
			);
		assert.equal(await lookup(), undefined);
		await counter(root).replay();
		assert.equal(await lookup(), 1);
		writeFileSync(join(root, "a.ts"), "export const a = 2;\n");
		assert.equal(await lookup(), undefined);
	});

	it("replays an earlier tree after an edit is reverted", async () => {
		const root = repository();
		const check = counter(root);
		await check.replay();
		writeFileSync(join(root, "a.ts"), "export const a = 2;\n");
		await check.replay();
		writeFileSync(join(root, "a.ts"), "export const a = 1;\n");
		assert.equal(await check.replay(), 1);
		assert.equal(check.runs, 2);
	});

	it("reads submodule state inside a git hook that sets GIT_INDEX_FILE", async () => {
		const inner = repository();
		const root = repository();
		git(root, [
			"-c",
			"protocol.file.allow=always",
			"submodule",
			"add",
			"-q",
			inner,
			"inner",
		]);
		git(root, ["commit", "-qm", "submodule"]);
		const previous = process.env.GIT_INDEX_FILE;
		process.env.GIT_INDEX_FILE = ".git/index";
		try {
			assert.equal(await counter(root).replay(), 1);
		} finally {
			if (previous === undefined) delete process.env.GIT_INDEX_FILE;
			else process.env.GIT_INDEX_FILE = previous;
		}
	});

	it("keys each verdict by its arguments", async () => {
		const root = repository();
		await counter(root, ["--json"]).replay();
		const strict = counter(root, ["--strict"]);
		await strict.replay();
		assert.equal(strict.runs, 1);
	});
});

describe("module facts cache", () => {
	it("reuses stored facts for identical source and parses new source", () => {
		const root = repository();
		const directory = join(root, ".git", "hobo-lint");
		let parsed = 0;
		const read = (cache: ReturnType<typeof moduleFactsCache>, source: string) =>
			cache.read("a.ts", source, () => {
				parsed += 1;
				return readModule(source, "a.ts");
			});
		const first = moduleFactsCache(root, directory);
		read(first, 'import "x";\n');
		first.save();
		const second = moduleFactsCache(root, directory);
		assert.deepEqual(
			read(second, 'import "x";\n').imports.map((entry) => entry.specifier),
			["x"],
		);
		assert.equal(parsed, 1);
		assert.deepEqual(
			read(second, 'import "y";\n').imports.map((entry) => entry.specifier),
			["y"],
		);
		assert.equal(parsed, 2);
	});
});
