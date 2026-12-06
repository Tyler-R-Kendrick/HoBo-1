import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import {
	cacheDirOf,
	entryHash,
	lacksRemoteTurboCacheTier,
	localReadOnly,
	parseRunTasks,
	planPrune,
} from "../ci/turbo-cache-prune.mts";

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 10, 3);

const ENTRY = (hash: string) => [
	`${hash}.tar.zst`,
	`${hash}-meta.json`,
	`${hash}-manifest.json`,
];

const files = (hash: string, ageDays: number) =>
	ENTRY(hash).map((name) => ({ name, mtimeMs: NOW - ageDays * DAY_MS }));

const hit = (hash: string) => ({ hash, missed: false });
const miss = (hash: string) => ({ hash, missed: true });

function withoutCacheEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const {
		TURBO_CACHE: _cache,
		TURBO_CACHE_DIR: _dir,
		HOBO_TURBO_CACHE_SHARED: _shared,
		HOBO_TURBO_CACHE_RUN_SHARED: _runShared,
		...rest
	} = env;
	return rest;
}

describe("turbo-cache-prune", () => {
	const dirs: string[] = [];
	after(() => {
		for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	});

	function workspace(
		cache: readonly string[],
		runs: ReadonlyMap<string, string>,
	): string {
		const root = mkdtempSync(join(tmpdir(), "turbo-cache-prune-"));
		dirs.push(root);
		mkdirSync(join(root, ".turbo", "runs"), { recursive: true });
		mkdirSync(join(root, ".turbo", "cache"), { recursive: true });
		for (const file of cache) {
			writeFileSync(join(root, ".turbo", "cache", file), "x");
		}
		for (const [name, body] of runs) {
			writeFileSync(join(root, ".turbo", "runs", name), body);
		}
		return root;
	}

	function prune(
		root: string,
		env: Readonly<Record<string, string>> = {},
	): string {
		const output = join(root, "github-output");
		writeFileSync(output, "");
		execFileSync(
			process.execPath,
			[
				"--experimental-strip-types",
				"--no-warnings",
				"scripts/ci/turbo-cache-prune.mts",
				root,
			],
			{
				stdio: "pipe",
				env: {
					...withoutCacheEnv(process.env),
					GITHUB_OUTPUT: output,
					...env,
				},
			},
		);
		return readFileSync(output, "utf8");
	}

	it("maps every file of an entry to its hash", () => {
		assert.deepEqual(ENTRY("01f4a4c506f562bf").map(entryHash), [
			"01f4a4c506f562bf",
			"01f4a4c506f562bf",
			"01f4a4c506f562bf",
		]);
	});

	it("parses tasks and their cache status, and rejects anything else", () => {
		assert.deepEqual(
			parseRunTasks(
				JSON.stringify({
					tasks: [
						{ taskId: "p#build", hash: "aa", cache: { status: "HIT" } },
						{ taskId: "q#build", hash: "bb", cache: { status: "MISS" } },
						{ taskId: "r#build", hash: "cc" },
					],
				}),
			),
			[hit("aa"), miss("bb"), hit("cc")],
		);
		assert.equal(
			parseRunTasks(JSON.stringify({ tasks: [{ hash: "" }] })),
			undefined,
		);
		assert.equal(parseRunTasks("{}"), undefined);
		assert.equal(parseRunTasks("not json"), undefined);
	});

	it("keeps recently used entries a run did not touch and drops stale ones", () => {
		const plan = planPrune(
			[...files("aa", 0), ...files("bb", 3), ...files("cc", 8)],
			[hit("aa")],
			NOW,
			7,
		);
		assert.deepEqual([...plan.keep].sort(), ENTRY("aa").sort());
		assert.deepEqual([...plan.drop].sort(), ENTRY("cc").sort());
	});

	it("keeps an entry a run used however old its files are", () => {
		const plan = planPrune(files("aa", 30), [hit("aa")], NOW, 7);
		assert.deepEqual([...plan.keep].sort(), ENTRY("aa").sort());
		assert.deepEqual(plan.drop, []);
	});

	it("saves only when a missed task left an entry", () => {
		assert.equal(planPrune(files("aa", 0), [hit("aa")], NOW, 7).save, false);
		assert.equal(planPrune(files("aa", 0), [miss("aa")], NOW, 7).save, true);
		assert.equal(planPrune(files("aa", 0), [miss("bb")], NOW, 7).save, false);
	});

	it("saves only newly written entries for a shared run", () => {
		const root = workspace(
			[...ENTRY("aa"), ...ENTRY("bb")],
			new Map([
				[
					"run.json",
					JSON.stringify({
						tasks: [
							{ hash: "aa", cache: { status: "HIT" } },
							{ hash: "bb", cache: { status: "MISS" } },
						],
					}),
				],
			]),
		);
		assert.equal(
			prune(root, { HOBO_TURBO_CACHE_RUN_SHARED: "1" }),
			"save=true\n",
		);
		assert.deepEqual(
			readdirSync(join(root, ".turbo", "cache")).sort(),
			ENTRY("bb").sort(),
		);
	});

	it("deletes nothing and saves nothing without run summaries", () => {
		assert.deepEqual(planPrune(files("aa", 30), [], NOW, 7), {
			keep: [],
			drop: [],
			save: false,
		});
	});

	it("leaves the cache as restored and saves when a summary is unreadable", () => {
		const root = workspace(
			[...ENTRY("aa"), ...ENTRY("bb")],
			new Map([
				["a.json", JSON.stringify({ tasks: [{ hash: "aa" }] })],
				["b.json", "{"],
			]),
		);
		const old = new Date(NOW - 30 * DAY_MS);
		for (const file of ENTRY("bb")) {
			utimesSync(join(root, ".turbo", "cache", file), old, old);
		}
		assert.equal(prune(root), "save=true\n");
		assert.equal(readdirSync(join(root, ".turbo", "cache")).length, 6);
	});

	it("saves only missed entries by default when no remote cache is configured", () => {
		const root = workspace(
			[...ENTRY("aa"), ...ENTRY("bb"), ...ENTRY("cc")],
			new Map([
				[
					"run.json",
					JSON.stringify({
						tasks: [
							{ taskId: "p#build", hash: "aa", cache: { status: "MISS" } },
						],
					}),
				],
			]),
		);
		const old = new Date(Date.now() - 30 * DAY_MS);
		for (const file of [...ENTRY("aa"), ...ENTRY("cc")]) {
			utimesSync(join(root, ".turbo", "cache", file), old, old);
		}
		assert.equal(prune(root), "save=true\n");
		const cache = join(root, ".turbo", "cache");
		assert.deepEqual(readdirSync(cache).sort(), ENTRY("aa").sort());
		for (const file of ENTRY("aa")) {
			assert.ok(Date.now() - statSync(join(cache, file)).mtimeMs < DAY_MS);
		}
	});

	it("keeps all used entries when HOBO_TURBO_CACHE_KEEP_DAYS is explicitly zero for main-build seeds", () => {
		const root = workspace(
			[...ENTRY("aa"), ...ENTRY("bb"), ...ENTRY("cc")],
			new Map([
				[
					"run.json",
					JSON.stringify({
						tasks: [
							{ taskId: "p#build", hash: "aa", cache: { status: "HIT" } },
							{ taskId: "q#build", hash: "bb", cache: { status: "MISS" } },
						],
					}),
				],
			]),
		);
		assert.equal(
			prune(root, { HOBO_TURBO_CACHE_KEEP_DAYS: "0" }),
			"save=true\n",
		);
		assert.deepEqual(
			readdirSync(join(root, ".turbo", "cache")).sort(),
			[...ENTRY("aa"), ...ENTRY("bb")].sort(),
		);
	});

	it("skips the save when every task hit the cache", () => {
		const root = workspace(
			ENTRY("aa"),
			new Map([
				[
					"run.json",
					JSON.stringify({
						tasks: [{ hash: "aa", cache: { status: "HIT" } }],
					}),
				],
			]),
		);
		assert.equal(prune(root), "save=false\n");
		assert.equal(readdirSync(join(root, ".turbo", "cache")).length, 3);
	});

	it("reads the cache Turbo wrote to: TURBO_CACHE_DIR, else .turbo/cache", () => {
		assert.equal(cacheDirOf("/r", {}), join("/r", ".turbo", "cache"));
		assert.equal(
			cacheDirOf("/r", { TURBO_CACHE_DIR: "" }),
			join("/r", ".turbo", "cache"),
		);
		assert.equal(
			cacheDirOf("/r", { TURBO_CACHE_DIR: "/pnpm-store/hobo-turbo-cache" }),
			"/pnpm-store/hobo-turbo-cache",
		);
	});

	it("treats only a local:r cache as read-only", () => {
		assert.equal(localReadOnly({ TURBO_CACHE: "local:r" }), true);
		assert.equal(localReadOnly({ TURBO_CACHE: "local:r,remote:ro" }), true);
		assert.equal(localReadOnly({ TURBO_CACHE: "local:rw,remote:r" }), false);
		assert.equal(localReadOnly({ TURBO_CACHE: "local:rw" }), false);
		assert.equal(localReadOnly({}), false);
	});

	it("detects a remote tier in TURBO_CACHE", () => {
		assert.equal(lacksRemoteTurboCacheTier({}), true);
		assert.equal(lacksRemoteTurboCacheTier({ TURBO_CACHE: "local:rw" }), true);
		assert.equal(
			lacksRemoteTurboCacheTier({ TURBO_CACHE: "local:rw,remote:ro" }),
			false,
		);
	});

	it("prunes the shared host cache by the same rule and never asks to save it", () => {
		const root = workspace(
			[],
			new Map([
				[
					"run.json",
					JSON.stringify({
						tasks: [{ hash: "aa", cache: { status: "MISS" } }],
					}),
				],
			]),
		);
		const shared = join(root, "host-cache");
		mkdirSync(shared);
		for (const file of [...ENTRY("aa"), ...ENTRY("bb"), ...ENTRY("cc")])
			writeFileSync(join(shared, file), "x");
		const old = new Date(Date.now() - 30 * DAY_MS);
		for (const file of [...ENTRY("aa"), ...ENTRY("cc")])
			utimesSync(join(shared, file), old, old);
		assert.equal(
			prune(root, {
				TURBO_CACHE_DIR: shared,
				HOBO_TURBO_CACHE_SHARED: "1",
				HOBO_TURBO_CACHE_RUN_SHARED: "1",
			}),
			"save=false\n",
		);
		assert.deepEqual(
			readdirSync(shared).sort(),
			[...ENTRY("aa"), ...ENTRY("bb")].sort(),
		);
		assert.equal(readdirSync(join(root, ".turbo", "cache")).length, 0);
	});

	it("leaves a read-only shared cache untouched", () => {
		const root = workspace(
			[],
			new Map([["run.json", JSON.stringify({ tasks: [{ hash: "aa" }] })]]),
		);
		const shared = join(root, "host-cache");
		mkdirSync(shared);
		for (const file of ENTRY("cc")) writeFileSync(join(shared, file), "x");
		const old = new Date(Date.now() - 30 * DAY_MS);
		for (const file of ENTRY("cc")) utimesSync(join(shared, file), old, old);
		assert.equal(
			prune(root, { TURBO_CACHE_DIR: shared, TURBO_CACHE: "local:r" }),
			"save=false\n",
		);
		assert.equal(readdirSync(shared).length, 3);
	});

	it("imports node builtins only, so it runs before install", () => {
		const source = readFileSync("scripts/ci/turbo-cache-prune.mts", "utf8");
		const specifiers = [...source.matchAll(/from "([^"]+)"/gu)].map(
			(match) => match[1],
		);
		assert.ok(specifiers.length > 0);
		for (const specifier of specifiers) {
			assert.match(specifier ?? "", /^node:/u);
		}
	});
});
