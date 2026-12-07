import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	BUILD_RESERVE_MB,
	BUILD_TASK_MB,
	buildTaskConcurrency,
	createWalker,
	exportTarget,
	planCommands,
	planDependentTests,
	planHasWorkspaceWork,
	planShardCount,
	planShardCountBalanced,
	type Repo,
	readRepo,
	shardTestPlan,
	type TestGraph,
	type TestPlan,
	turboTestGraph,
} from "../ci/dependent-tests.mts";

const manifest = (name: string, test: string, extra = {}) =>
	JSON.stringify({ name, scripts: { test }, ...extra });

const sources = new Map([
	[
		"packages/lib/package.json",
		manifest("@t/lib", "vitest run", {
			exports: {
				".": { types: "./dist/index.d.ts", default: "./dist/index.js" },
				"./client": {
					types: "./dist/client.d.ts",
					default: "./dist/client.js",
				},
				"./feat/*": "./dist/feat/*.js",
			},
		}),
	],
	[
		"packages/lib/src/index.ts",
		'export * from "./client.js";\nexport * from "./worker.js";\n',
	],
	["packages/lib/src/client.ts", "export const c = 1;\n"],
	[
		"packages/lib/src/worker.ts",
		'import { c } from "./client.js";\nexport const w = c;\n',
	],
	["packages/lib/src/feat/a.ts", "export const a = 1;\n"],
	["packages/lib/scripts/daemon.mts", 'import "../src/worker.js";\n'],
	["packages/lib/fixtures/x.json", "{}\n"],
	["packages/lib/test/lib.test.ts", 'import "../src/index.js";\n'],
	[
		"packages/app/package.json",
		manifest("@t/app", "vitest run", { exports: { ".": "./dist/cli.js" } }),
	],
	["packages/app/vitest.config.ts", "export default {};\n"],
	[
		"packages/app/src/cli.ts",
		[
			'import { c } from "@t/lib/client";',
			'const daemon = new URL("../../lib/scripts/daemon.mts", import.meta.url);',
			"export { c, daemon };",
			"",
		].join("\n"),
	],
	["packages/app/src/bin/app.ts", 'import "../cli.js";\n'],
	[
		"packages/app/test/cli.test.ts",
		'const bin = new URL("../dist/bin/app.js", import.meta.url);\n',
	],
	["packages/app/test/pure.test.ts", 'import { strict } from "node:assert";\n'],
	["packages/app/test/root.test.ts", 'import "@t/lib";\n'],
	["packages/app/test/feat.test.ts", 'import "@t/lib/feat/a";\n'],
	[
		"packages/app/test/data.test.ts",
		'const dir = join(here, "../../lib/fixtures");\n',
	],
	["packages/app/test/computed.test.ts", "await import(name);\n"],
	[
		"packages/app/test/layers.test.ts",
		[
			"// Reads nothing from `packages/lib/`; it lists it.",
			'const prefix = "packages/";',
			"",
		].join("\n"),
	],
	["packages/tool/package.json", manifest("@t/tool", "node --test test/*.ts")],
	["packages/tool/test/t.test.ts", 'import "@t/lib/client";\n'],
	["packages/conf/package.json", manifest("@t/conf", "vitest run")],
	["packages/conf/vitest.config.ts", 'import { c } from "@t/lib/client";\n'],
	["packages/conf/test/c.test.ts", 'import { strict } from "node:assert";\n'],
	["packages/none/package.json", manifest("@t/none", "vitest run")],
	["packages/none/test/x.test.ts", 'const guide = "../../../docs/guide.md";\n'],
	["packages/none/test/y.test.ts", "await import(name);\n"],
	["packages/conf/README.md", "# conf\n"],
	["docs/guide.md", "# guide\n"],
	["docs/other.md", "# other\n"],
	["pnpm-lock.yaml", "lockfileVersion: 9\n"],
]);

const repo: Repo = {
	files: new Set(sources.keys()),
	read: (path) => sources.get(path),
	workspaces: [
		{ dir: "packages/lib", name: "@t/lib", dependencies: [] },
		{ dir: "packages/app", name: "@t/app", dependencies: ["@t/lib"] },
		{ dir: "packages/tool", name: "@t/tool", dependencies: ["@t/lib"] },
		{ dir: "packages/conf", name: "@t/conf", dependencies: ["@t/lib"] },
		{ dir: "packages/none", name: "@t/none", dependencies: [] },
	],
	laneGlobs: ["packages/*"],
};

describe("planHasWorkspaceWork", () => {
	it("is false for an empty scoped plan and true for all or non-empty scoped", () => {
		assert.equal(
			planHasWorkspaceWork({
				mode: "scoped",
				full: [],
				subsets: new Map(),
				skipped: [],
			}),
			false,
		);
		assert.equal(planHasWorkspaceWork({ mode: "all", reason: "x" }), true);
		assert.equal(
			planHasWorkspaceWork({
				mode: "scoped",
				full: ["packages/ci/core"],
				subsets: new Map(),
				skipped: [],
			}),
			true,
		);
	});
});

describe("workspace test shards", () => {
	it("partitions whole suites and dependent subsets exactly once", () => {
		const plan = planDependentTests(["packages/lib/src/client.ts"], repo);
		assert.equal(plan.mode, "scoped");
		if (plan.mode !== "scoped") throw new Error("expected scoped plan");
		const shards = [0, 1, 2, 3].map((index) =>
			shardTestPlan(plan, repo.workspaces, index, 4),
		);
		const full = shards.flatMap((part) =>
			part.mode === "scoped" ? part.full : [],
		);
		const subsets = shards.flatMap((part) =>
			part.mode === "scoped" ? [...part.subsets] : [],
		);
		assert.deepEqual([...full].sort(), [...plan.full].sort());
		assert.equal(new Set(full).size, full.length);
		assert.deepEqual(
			subsets.sort(([a], [b]) => a.localeCompare(b)),
			[...plan.subsets].sort(([a], [b]) => a.localeCompare(b)),
		);
		assert.equal(new Set(subsets.map(([dir]) => dir)).size, subsets.length);
	});

	it("partitions every workspace that has a test task for a repo-wide plan and rejects invalid shards", () => {
		const plan: TestPlan = { mode: "all", reason: "global input" };
		const tested = repo.workspaces
			.map((ws) => ws.dir)
			.filter((dir) => dir !== "packages/none");
		const graph: TestGraph = () => [
			...tested.map((directory) => ({
				taskId: `${directory}#test`,
				task: "test",
				directory,
			})),
			{ taskId: "@t/lib#build", task: "build", directory: "packages/lib" },
		];
		const durations = { defaultSeconds: 1, seconds: new Map<string, number>() };
		for (const count of [4, 8, 16]) {
			const shards: ReturnType<typeof shardTestPlan>[] = [];
			for (let index = 0; index < count; index++)
				shards.push(
					shardTestPlan(plan, repo.workspaces, index, count, durations, graph),
				);
			const full: string[] = shards.flatMap((part) =>
				part.mode === "scoped" ? [...part.full] : [],
			);
			assert.deepEqual([...full].sort(), [...tested].sort(), `${count} shards`);
			assert.equal(new Set(full).size, full.length, `${count} shards`);
		}
		for (const broken of [
			() => [
				...graph([]),
				{ taskId: "@t/new#test", task: "test", directory: "packages/new" },
			],
			() => [],
		] satisfies TestGraph[])
			assert.throws(
				() => shardTestPlan(plan, repo.workspaces, 0, 4, durations, broken),
				/repo-wide test graph includes an undiscovered workspace/u,
			);
		for (const [index, count] of [
			[-1, 4],
			[4, 4],
			[0, 0],
			[0, 65],
			[0.5, 4],
		] as const)
			assert.throws(
				() => shardTestPlan(plan, repo.workspaces, index, count),
				/invalid workspace test shard/u,
			);
		assert.throws(
			() =>
				shardTestPlan(
					{
						mode: "scoped",
						full: ["packages/lib"],
						subsets: new Map([["packages/lib", ["test/lib.test.ts"]]]),
						skipped: [],
					},
					repo.workspaces,
					0,
					4,
				),
			/both a whole suite and a subset/u,
		);
	});
});

describe("workspace test shards on this repository", () => {
	it("keeps CLI test file filters unambiguous", () => {
		const prefix = "apps/cli/";
		const files = [...readRepo().files]
			.filter(
				(file) =>
					file.startsWith(prefix) &&
					/\.(?:test|spec)\.(?:[cm]?[jt]s|[jt]sx)$/u.test(file),
			)
			.map((file) => file.slice(prefix.length).toLocaleLowerCase());
		assert.equal(
			new Set(files).size,
			files.length,
			"case-insensitive test paths must be unique",
		);
		for (const selected of files)
			for (const candidate of files)
				if (candidate !== selected)
					assert.ok(
						!candidate.includes(selected),
						`${selected} also matches ${candidate}`,
					);
	});
	it("carries every workspace turbo would test in exactly one shard", () => {
		const tasks = turboTestGraph([]);
		const tested = [
			...new Set(
				tasks
					.filter((task) => task.task === "test")
					.map((task) => task.directory),
			),
		].sort();
		assert.ok(tested.length > 0);
		const workspaces = readRepo().workspaces;
		const parts = [0, 1, 2, 3].map((index) =>
			shardTestPlan(
				{ mode: "all", reason: "global input" },
				workspaces,
				index,
				4,
				undefined,
				() => tasks,
			),
		);
		const carried = parts.flatMap((part) =>
			part.mode === "scoped"
				? [...part.full, ...(part.vitestShards?.keys() ?? [])]
				: [],
		);
		assert.deepEqual([...new Set(carried)].sort(), tested);
		const whole = parts.flatMap((part) =>
			part.mode === "scoped" ? part.full : [],
		);
		assert.equal(new Set(whole).size, whole.length);
		const sliceDirs = new Set(
			parts.flatMap((part) =>
				part.mode === "scoped" ? [...(part.vitestShards?.keys() ?? [])] : [],
			),
		);
		assert.ok(sliceDirs.size > 0, "expected apps/cli to be sliced");
		const seen = new Map<string, number>();
		for (const part of parts) {
			if (part.mode !== "scoped") continue;
			for (const [dir, spec] of part.vitestShards ?? new Map()) {
				assert.ok(!part.full.includes(dir), `${dir} both whole and sliced`);
				assert.ok(spec.count > 1, `${dir} sliced into ${spec.count}`);
				for (const index of spec.indexes) {
					assert.ok(
						index >= 0 && index < spec.count,
						`${dir} index ${index} of ${spec.count}`,
					);
					const key = `${dir}:${index}`;
					assert.ok(!seen.has(key), `${key} carried twice`);
					seen.set(key, spec.count);
				}
			}
		}
		for (const [key, count] of seen)
			assert.equal(
				[...seen.keys()].filter((other) =>
					other.startsWith(`${key.split(":")[0]}:`),
				).length,
				count,
				`${key}: all ${count} file shards carried`,
			);
	});
});

describe("vitest file shards of a heavy whole suite", () => {
	const heavy: Repo = {
		...extend(repo, {
			"apps/cli/package.json": manifest("@t/hobo", "vitest run"),
			"apps/cli/test/h1.test.ts": 'import { strict } from "node:assert";\n',
			"apps/cli/test/h2.test.ts": 'import { strict } from "node:assert";\n',
			"apps/cli/test/h3.test.ts": 'import { strict } from "node:assert";\n',
			"apps/cli/test/h4.test.ts": 'import { strict } from "node:assert";\n',
		}),
		workspaces: [
			...repo.workspaces,
			{ dir: "apps/cli", name: "@t/hobo", dependencies: [] },
		],
	};
	const durations = {
		defaultSeconds: 1,
		seconds: new Map<string, number>([["apps/cli", 180]]),
	};
	const plan: TestPlan = {
		mode: "scoped",
		full: ["apps/cli"],
		subsets: new Map(),
		skipped: [],
	};

	it("splits the heavy suite into vitest shards carried by different shards", () => {
		const parts = [0, 1, 2, 3].map((index) =>
			shardTestPlan(
				plan,
				heavy.workspaces,
				index,
				4,
				durations,
				undefined,
				heavy,
			),
		);
		const indexes = parts.flatMap(
			(part) =>
				(part.mode === "scoped"
					? part.vitestShards?.get("apps/cli")
					: undefined
				)?.indexes ?? [],
		);
		assert.deepEqual(indexes.sort(), [0, 1, 2, 3]);
		for (const part of parts) {
			if (part.mode !== "scoped") continue;
			const spec = part.vitestShards?.get("apps/cli");
			assert.ok(spec, "every shard carries a file shard of the heavy suite");
			assert.equal(spec.count, 4);
			assert.ok(!part.full.includes("apps/cli"));
		}
	});

	it("keeps the heavy suite whole when its script is not plain vitest", () => {
		const custom = extend(heavy, {
			"apps/cli/package.json": manifest(
				"@t/hobo",
				"pnpm run build && vitest run",
			),
		});
		const part = shardTestPlan(
			plan,
			custom.workspaces,
			0,
			2,
			durations,
			undefined,
			custom,
		);
		assert.equal(part.mode, "scoped");
		if (part.mode !== "scoped") return;
		assert.deepEqual(part.full, ["apps/cli"]);
		assert.equal(part.vitestShards, undefined);
	});

	it("keeps the heavy suite whole under its target weight", () => {
		const light = {
			defaultSeconds: 1,
			seconds: new Map(durations.seconds).set("apps/cli", 45),
		};
		const part = shardTestPlan(
			plan,
			heavy.workspaces,
			0,
			2,
			light,
			undefined,
			heavy,
		);
		assert.equal(part.mode, "scoped");
		if (part.mode !== "scoped") return;
		assert.deepEqual(part.full, ["apps/cli"]);
	});

	it("does not slice a dependent subset of the heavy package", () => {
		const subset: TestPlan = {
			mode: "scoped",
			full: [],
			subsets: new Map([["apps/cli", ["test/h1.test.ts"]]]),
			skipped: [],
		};
		const part = shardTestPlan(
			subset,
			heavy.workspaces,
			0,
			2,
			durations,
			undefined,
			heavy,
		);
		assert.equal(part.mode, "scoped");
		if (part.mode !== "scoped") return;
		assert.deepEqual(part.subsets.get("apps/cli"), ["test/h1.test.ts"]);
		assert.equal(part.vitestShards, undefined);
		assert.equal(
			planShardCount(subset, 8, {
				durations: { defaultSeconds: 200, seconds: durations.seconds },
				repo: heavy,
			}),
			1,
		);
	});

	it("splits a large selected subset without adding tests or running it unsharded", () => {
		const files = ["test/h1.test.ts", "test/h2.test.ts", "test/h3.test.ts"];
		const subset: TestPlan = {
			mode: "scoped",
			full: [],
			subsets: new Map([["apps/cli", files]]),
			skipped: [],
		};
		assert.equal(planShardCount(subset, 8, { durations, repo: heavy }), 3);
		const parts = [0, 1, 2].map((index) =>
			shardTestPlan(
				subset,
				heavy.workspaces,
				index,
				3,
				durations,
				undefined,
				heavy,
			),
		);
		const indexes = parts.flatMap((part) =>
			part.mode === "scoped"
				? (part.vitestShards?.get("apps/cli")?.indexes ?? [])
				: [],
		);
		assert.deepEqual(indexes.sort(), [0, 1, 2]);
		for (const part of parts) {
			assert.equal(part.mode, "scoped");
			if (part.mode !== "scoped") throw new Error("expected scoped plan");
			assert.deepEqual(part.subsets.get("apps/cli"), files);
			const commands = planCommands(
				part,
				[],
				"1",
				() => [],
				undefined,
				() => "vitest run",
			);
			assert.equal(commands.length, 1);
			assert.ok(commands[0]?.some((arg) => /^--shard=[123]\/3$/u.test(arg)));
			for (const file of files) assert.ok(commands[0]?.includes(file));
		}
	});

	it("executes each selected file exactly once across real Vitest shards", () => {
		const root = mkdtempSync(join(tmpdir(), "hobo selected tests "));
		try {
			const config = join(root, "vitest.config.mjs");
			writeFileSync(
				config,
				'export default { test: { globals: true, include: ["*.test.ts"], maxWorkers: 1, fileParallelism: false } };\n',
			);
			const files = ["one.test.ts", "two.test.ts", "three.test.ts"];
			for (const file of files)
				writeFileSync(
					join(root, file),
					`test(${JSON.stringify(file)}, () => {});\n`,
				);
			const ran: string[] = [];
			for (let index = 1; index <= 3; index++) {
				const report = join(root, `result-${index}.json`);
				const result = spawnSync(
					"pnpm",
					[
						"exec",
						"vitest",
						"run",
						"--config",
						config,
						"--root",
						root,
						"--reporter=json",
						`--outputFile=${report}`,
						`--shard=${index}/3`,
						...files,
					],
					{ encoding: "utf8", timeout: 30_000 },
				);
				assert.equal(result.status, 0, result.stderr);
				const output = JSON.parse(readFileSync(report, "utf8")) as {
					testResults: { name: string }[];
				};
				ran.push(...output.testResults.map((item) => basename(item.name)));
			}
			assert.deepEqual(ran.sort(), files.sort());
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("plans enough shards for the file shards of one heavy suite", () => {
		assert.equal(planShardCount(plan, 8, { durations, repo: heavy }), 4);
		const light = {
			mode: "scoped",
			full: ["apps/cli"],
			subsets: new Map(),
			skipped: [],
		} satisfies TestPlan;
		const lightDurations = {
			defaultSeconds: 1,
			seconds: new Map<string, number>([["apps/cli", 45]]),
		};
		assert.equal(
			planShardCount(light, 8, { durations: lightDurations, repo: heavy }),
			1,
		);
	});

	it("runs one --only test task per vitest file shard", () => {
		const graph: TestGraph = (dirs) => [
			{ taskId: "@t/hobo#build", task: "build", directory: "apps/cli" },
			{
				taskId: "@t/adapter#build",
				task: "build",
				directory: "packages/adapter",
			},
			...(dirs.includes("apps/cli")
				? [
						{
							taskId: "@t/hobo#test",
							task: "test",
							directory: "apps/cli",
						},
					]
				: []),
		];
		const commands = planCommands(
			{
				mode: "scoped",
				full: [],
				vitestShards: new Map([["apps/cli", { count: 4, indexes: [2, 0] }]]),
				subsets: new Map(),
				skipped: [],
			},
			[],
			"1",
			graph,
		);
		assert.deepEqual(commands, [
			[
				"exec",
				"turbo",
				"run",
				"@t/hobo#build",
				"@t/adapter#build",
				"--continue",
				"--concurrency=1",
			],
			[
				"exec",
				"turbo",
				"run",
				"test",
				"--filter=./apps/cli",
				"--only",
				"--concurrency=1",
				"--",
				"--passWithNoTests",
				"--shard=1/4",
			],
			[
				"exec",
				"turbo",
				"run",
				"test",
				"--filter=./apps/cli",
				"--only",
				"--concurrency=1",
				"--",
				"--passWithNoTests",
				"--shard=3/4",
			],
		]);
	});
});

describe("duration-based shard planning", () => {
	const plan: TestPlan = {
		mode: "scoped",
		full: ["packages/a", "packages/b", "packages/c"],
		subsets: new Map([["packages/d", ["test/x.test.ts"]]]),
		skipped: [],
	};
	const durations = (seconds: number) => ({
		defaultSeconds: seconds,
		seconds: new Map<string, number>(),
	});

	it("fits the same workspaces and subsets to the measured wall budget", () => {
		assert.equal(planShardCountBalanced(plan, [], 8, 180, durations(10)), 1);
		assert.equal(planShardCountBalanced(plan, [], 8, 180, durations(120)), 4);
		assert.equal(planShardCountBalanced(plan, [], 2, 180, durations(120)), 2);
	});

	it("assigns each workspace once and bounds an indivisible slow suite to one runner", () => {
		const count = planShardCountBalanced(plan, [], 8, 180, durations(120));
		const units = Array.from({ length: count }, (_, index) =>
			shardTestPlan(plan, [], index, count, durations(120)),
		).flatMap((part) =>
			part.mode === "scoped" ? [...part.full, ...part.subsets.keys()] : [],
		);
		assert.deepEqual(units.sort(), [
			"packages/a",
			"packages/b",
			"packages/c",
			"packages/d",
		]);
		const one: TestPlan = {
			mode: "scoped",
			full: ["packages/a"],
			subsets: new Map(),
			skipped: [],
		};
		assert.equal(planShardCountBalanced(one, [], 8, 180, durations(300)), 1);
	});

	it("rejects invalid shard caps and wall budgets", () => {
		for (const cap of [0, 65, 1.5, Number.NaN])
			assert.throws(
				() => planShardCountBalanced(plan, [], cap, 180),
				/invalid workspace test shard/u,
			);
		for (const target of [0, -1, Number.NaN])
			assert.throws(
				() => planShardCountBalanced(plan, [], 8, target),
				/invalid workspace shard target/u,
			);
	});
});

describe("--plan-shards", () => {
	const script = fileURLToPath(
		new URL("../ci/dependent-tests.mts", import.meta.url),
	);
	const plan = (flag: string, changed: string) =>
		spawnSync(
			process.execPath,
			["--experimental-strip-types", "--no-warnings", script, flag],
			{
				cwd: fileURLToPath(new URL("../..", import.meta.url)),
				input: changed,
				encoding: "utf8",
			},
		);

	it("prints the shard list alone on stdout and the plan on stderr", () => {
		const scopedPlan = plan("--plan-shards=8", "docs/ci/performance.md\n");
		assert.equal(scopedPlan.status, 0, scopedPlan.stderr);
		assert.match(scopedPlan.stdout, /^\[0(?:, [1-7])*\]\n$/u);
		assert.match(scopedPlan.stderr, /^dependent-tests: /u);
		const repoWide = plan("--plan-shards=3", "pnpm-lock.yaml\n");
		assert.equal(repoWide.stdout, "[0, 1, 2]\n");
		assert.match(repoWide.stderr, /whole workspace/u);
	});

	it("rejects a cap that is not a count", () => {
		for (const flag of [
			"--plan-shards",
			"--plan-shards=",
			"--plan-shards=x",
			"--plan-shards=0",
			"--plan-shards=65",
		]) {
			const bad = plan(flag, "docs/ci/performance.md\n");
			assert.equal(bad.status, 2, flag);
			assert.equal(bad.stdout, "", flag);
			assert.match(bad.stderr, /expected --plan-shards=MAX/u, flag);
		}
	});
});

function scoped(plan: TestPlan) {
	assert.equal(plan.mode, "scoped");
	if (plan.mode !== "scoped") throw new Error("unreachable");
	return {
		full: plan.full,
		subsets: Object.fromEntries(plan.subsets),
		skipped: plan.skipped,
	};
}

function extend(base: Repo, more: Readonly<Record<string, string>>): Repo {
	const added = new Map(Object.entries(more));
	return {
		files: new Set([...base.files, ...added.keys()]),
		read: (path) => added.get(path) ?? base.read(path),
		workspaces: base.workspaces,
	};
}

const rootConfigRepo: Repo = {
	...extend(repo, {
		"vitest.config.ts": [
			'import { fileURLToPath } from "node:url";',
			"export default { test: { globalSetup: [",
			'	fileURLToPath(new URL("./test/setup/homes.ts", import.meta.url)),',
			"] } };",
			"",
		].join("\n"),
		"test/setup/homes.ts": "export default () => {};\n",
		"packages/heavy/package.json": manifest(
			"@t/heavy",
			"pnpm run build && vitest run",
		),
		"packages/heavy/vitest.config.ts":
			'import root from "../../vitest.config.js";\nexport default root;\n',
		"packages/heavy/test/h.test.ts": 'import { strict } from "node:assert";\n',
		"packages/merged/package.json": manifest("@t/merged", "vitest run"),
		"packages/merged/vitest.config.ts":
			'import root from "../../vitest.config.js";\nexport default root;\n',
		"packages/merged/test/m.test.ts": 'import { strict } from "node:assert";\n',
	}),
	workspaces: [
		...repo.workspaces,
		{ dir: "packages/heavy", name: "@t/heavy", dependencies: [] },
		{ dir: "packages/merged", name: "@t/merged", dependencies: [] },
	],
};

describe("a bystander whose test script is not plain vitest", () => {
	for (const path of ["vitest.config.ts", "test/setup/homes.ts"])
		it(`runs whole when its config reaches ${path}`, () => {
			assert.deepEqual(scoped(planDependentTests([path], rootConfigRepo)), {
				full: ["packages/heavy", "packages/merged"],
				subsets: {},
				skipped: [],
			});
		});

	it("runs whole when one of its tests reaches the path, and not otherwise", () => {
		const reading = extend(rootConfigRepo, {
			"packages/heavy/test/guide.test.ts":
				'const guide = "../../../docs/guide.md";\n',
		});
		assert.deepEqual(scoped(planDependentTests(["docs/guide.md"], reading)), {
			full: ["packages/heavy"],
			subsets: { "packages/none": ["test/x.test.ts"] },
			skipped: [],
		});
		assert.deepEqual(
			scoped(planDependentTests(["docs/other.md"], rootConfigRepo)),
			{ full: [], subsets: {}, skipped: [] },
		);
	});
});

describe("a package that imports another by relative path", () => {
	it("runs the tests that reach the change without declaring the dependency", () => {
		const reaching = extend(repo, {
			"packages/none/test/reach.test.ts": 'import "../../lib/src/worker.js";\n',
		});
		assert.deepEqual(
			scoped(planDependentTests(["packages/lib/src/worker.ts"], reaching))
				.subsets["packages/none"],
			["test/reach.test.ts"],
		);
	});
});

describe("a bare ./ or ../ literal", () => {
	const literals = extend(repo, {
		"packages/lib/src/feat/spec.ts":
			'export const relative = (entry: string) => entry.startsWith("./");\n',
		"packages/lib/src/feat/root.ts":
			'export const root = new URL("../", import.meta.url);\n',
		"packages/app/test/spec.test.ts": 'import "@t/lib/feat/spec";\n',
		"packages/app/test/root-url.test.ts": 'import "@t/lib/feat/root";\n',
	});

	it("is no edge in a string test, and the base of a module URL is", () => {
		assert.deepEqual(
			scoped(planDependentTests(["packages/lib/src/worker.ts"], literals))
				.subsets["packages/app"],
			["test/computed.test.ts", "test/root-url.test.ts", "test/root.test.ts"],
		);
	});

	const reads = (source: string) => {
		const tree = extend(repo, {
			"packages/lib/src/feat/form.ts": `${source}\n`,
			"packages/app/test/form.test.ts": 'import "@t/lib/feat/form";\n',
		});
		return (
			scoped(planDependentTests(["packages/lib/src/feat/a.ts"], tree)).subsets[
				"packages/app"
			]?.includes("test/form.test.ts") ?? false
		);
	};

	for (const source of [
		'const root = new URL("../", import.meta.url);',
		'const root = new URL(/* package root */ "../", import.meta.url);',
		'const root = new URL("../" as string, import.meta.url);',
		'const root = new URL("../", pathToFileURL(__filename));',
		'const root = join(dirname(fileURLToPath(import.meta.url)), "../");',
		'const root = resolve(import.meta.dirname, "../");',
		'const here = join(__dirname, "./");',
		'const names = readdirSync("../");',
		'spawnSync("node", ["x"], { cwd: join(here, "../") });',
		'spawnSync("node", ["x"], { cwd: "../" });',
		'const path = (n: string) => "../" + n;',
		"const root = path.resolve(here, `../`);",
		'const t = (s: string) => s.replace(/^src/u, "./");',
		'const t = (s: string) => s.replaceAll(sep, "../");',
		'const t = (s: string) => s.replace("@/", "../");',
		'const t = (s: string) =>\n\ts.replace(\n\t\t"@/",\n\t\t"../",\n\t);',
		'const text = readFileSync(new URL(s.replace("@/", "../"), import.meta.url));',
		'const root = join(here, // was: root ===\n\t"../");',
		'const root = join(here, // not s.startsWith(\n\t"../");',
		'const inside = (p: string) => p.startsWith(resolve(here, "../"));',
		'const listed = (n: string) => readdirSync("./").includes(n);',
		'const roots = ["./", "../"].map((dir) => readdirSync(join(here, dir)));',
	])
		it(`is a directory edge in \`${source}\``, () => {
			assert.equal(reads(source), true);
		});

	it("is no edge only as a string test's argument, a comparison's operand or a case label", () => {
		for (const source of [
			'const t = (s: string) => s.startsWith("./");',
			'const t = (s: string) => s.startsWith("../");',
			'const t = (s: string) => s?.endsWith("../");',
			'const t = (s: string) => s.includes("../");',
			'const t = (s: string) => s.replace("./", "");',
			'const t = (s: string) => s.replaceAll("../", "");',
			'const t = (s: string) => s === "./";',
			'const t = (s: string) => s !== "../";',
			'const t = (s: string) => s == "./";',
			'const t = (s: string) => s != "../";',
			'const t = (s: string) => "./" === s;',
			'const t = (s: string) => "../" !== s;',
			'switch (s) {\n\tcase "./":\n\tcase "../":\n\t\tbreak;\n}',
		])
			assert.equal(reads(source), false, source);
		for (const source of [
			'const t = (s: string) => s.startsWith( // relative\n\t"./");',
			'const t = (s: string) =>\n\ts === // the root\n\t"../";',
			'const t = (s: string) => "../" // the root\n\t=== s;',
		])
			assert.equal(reads(source), false, source);
		assert.equal(
			reads('const roots = [\n\t"compared with === //",\n\t"../",\n];'),
			true,
		);
		for (const source of [
			'const t = (s: string) => s.startsWith(join(here, "../"));',
			'const t = (s: string) => s.replace(readFileSync(a, "utf8"), "../");',
			'const t = (s: string) => (s === "x" ? readdirSync("../") : []);',
			'const t = { case: "../" };',
			'const t = s >= "../";',
		])
			assert.equal(reads(source), true, source);
	});

	it("stays a directory edge where the directory holds an index file", () => {
		const tree = extend(repo, {
			"packages/lib/src/feat/root.ts":
				'export const root = new URL("../", import.meta.url);\n',
			"packages/app/test/root-url.test.ts": 'import "@t/lib/feat/root";\n',
		});
		assert.deepEqual(
			scoped(planDependentTests(["packages/lib/fixtures/x.json"], tree))
				.subsets["packages/app"],
			["test/computed.test.ts", "test/data.test.ts"],
		);
		assert.deepEqual(
			scoped(planDependentTests(["packages/lib/src/feat/a.ts"], tree)).subsets[
				"packages/app"
			],
			["test/computed.test.ts", "test/feat.test.ts", "test/root-url.test.ts"],
		);
	});
});

describe("a package's manifest and build config", () => {
	const built: Repo = {
		...extend(repo, {
			"packages/lib/package.json": manifest("@t/lib", "vitest run", {
				scripts: {
					test: "vitest run",
					build: "tsc -p tsconfig.build.json",
					typecheck: "tsc -p tsconfig.json --noEmit",
				},
				exports: {
					".": "./dist/index.js",
					"./client": "./dist/client.js",
					"./feat/*": "./dist/feat/*.js",
				},
			}),
			"packages/lib/tsconfig.json": "{}\n",
			"packages/lib/tsconfig.build.json": "{}\n",
			"packages/lib/tsconfig.unused.json": "{}\n",
			"packages/app/tsconfig.json": "{}\n",
			"packages/top/package.json": manifest("@t/top", "vitest run"),
			"packages/top/test/top.test.ts": 'import "@t/app";\n',
			"packages/top/test/pure.test.ts":
				'import { strict } from "node:assert";\n',
			"packages/none/test/reach.test.ts": 'import "../../lib/src/worker.js";\n',
		}),
		workspaces: [
			...repo.workspaces,
			{ dir: "packages/top", name: "@t/top", dependencies: ["@t/app"] },
		],
	};
	const importersOfLib = {
		full: ["packages/conf", "packages/lib", "packages/tool"],
		subsets: {
			"packages/app": [
				"test/cli.test.ts",
				"test/computed.test.ts",
				"test/feat.test.ts",
				"test/root.test.ts",
			],
			"packages/none": ["test/reach.test.ts"],
			"packages/top": ["test/top.test.ts"],
		},
		skipped: [],
	};

	for (const path of [
		"packages/lib/package.json",
		"packages/lib/tsconfig.json",
		"packages/lib/tsconfig.build.json",
	])
		it(`runs everything that imports the package when ${path} changes`, () => {
			assert.deepEqual(
				scoped(planDependentTests([path], built)),
				importersOfLib,
			);
			assert.deepEqual(
				scoped(
					planDependentTests(["packages/lib/tsconfig.unused.json"], built),
				),
				{
					full: ["packages/lib", "packages/tool"],
					subsets: { "packages/app": ["test/computed.test.ts"] },
					skipped: ["packages/conf", "packages/top"],
				},
			);
		});

	describe("beyond the root tsconfig", () => {
		const configured = extend(built, {
			"packages/lib/package.json": manifest("@t/lib", "vitest run", {
				scripts: {
					test: "vitest run",
					build: "tsc -p tsconfig.json && tsup",
					types: "tsc -p config/tsconfig.types.json",
				},
				exports: {
					".": "./dist/index.js",
					"./client": "./dist/client.js",
					"./feat/*": "./dist/feat/*.js",
				},
			}),
			"packages/lib/tsconfig.json":
				'{\n\t// shared options\n\t"extends": "./config/tsconfig.shared.json",\n}\n',
			"packages/lib/config/tsconfig.shared.json":
				'{ "extends": ["./base/strict", "../../../tsconfig.base.json"] }\n',
			"packages/lib/config/base/strict.json": "{}\n",
			"packages/lib/config/tsconfig.types.json": "{}\n",
			"packages/lib/config/tsconfig.unused.json": "{}\n",
			"packages/lib/turbo.json": '{ "extends": ["//"] }\n',
			"packages/lib/tsup.config.ts": "export default {};\n",
			"packages/lib/vite.config.ts": "export default {};\n",
			"packages/app/package.json": manifest("@t/app", "vitest run", {
				scripts: { test: "vitest run", build: "tsc -b && vite build" },
				exports: { ".": "./dist/cli.js" },
			}),
			"packages/app/vite.config.mts": "export default {};\n",
			"tsconfig.base.json": "{}\n",
		});
		const plan = (path: string) =>
			scoped(planDependentTests([path], configured));

		for (const [what, path] of [
			["a tsconfig a script names by path", "config/tsconfig.types.json"],
			["a tsconfig the root one extends", "config/tsconfig.shared.json"],
			["a config at the end of an extends chain", "config/base/strict.json"],
			["the package's turbo.json", "turbo.json"],
			["the config of a bundler a script runs", "tsup.config.ts"],
		] as const)
			it(`runs everything that imports the package when ${what} changes`, () => {
				assert.deepEqual(plan(`packages/lib/${path}`), importersOfLib);
				for (const own of ["config/tsconfig.unused.json", "vite.config.ts"])
					assert.deepEqual(
						plan(`packages/lib/${own}`).subsets["packages/top"],
						undefined,
						own,
					);
			});

		it("runs the importers of a package when its vite config changes and a script runs vite", () => {
			assert.deepEqual(plan("packages/app/vite.config.mts"), {
				full: ["packages/app"],
				subsets: { "packages/top": ["test/top.test.ts"] },
				skipped: [],
			});
		});
	});

	it("does not count a directory read as entering the package", () => {
		const plan = (path: string) =>
			scoped(planDependentTests([path], built)).subsets["packages/app"] ?? [];
		assert.ok(
			plan("packages/lib/fixtures/x.json").includes("test/data.test.ts"),
		);
		for (const input of [
			"packages/lib/package.json",
			"packages/lib/tsconfig.json",
		])
			assert.ok(!plan(input).includes("test/data.test.ts"), input);
	});

	it("runs the importers of a package that is itself a dependent", () => {
		for (const path of [
			"packages/app/package.json",
			"packages/app/tsconfig.json",
		])
			assert.deepEqual(scoped(planDependentTests([path], built)), {
				full: ["packages/app"],
				subsets: { "packages/top": ["test/top.test.ts"] },
				skipped: [],
			});
	});
});

describe("the walk's cost", () => {
	const packages = Array.from(
		{ length: 40 },
		(_, index) => `packages/p${index}`,
	);
	const files = new Map<string, string>();
	for (const dir of packages) {
		files.set(
			`${dir}/package.json`,
			manifest(`@t/${dir.slice(9)}`, "vitest run"),
		);
		files.set(`${dir}/src/index.ts`, "export const value = 1;\n");
		for (let index = 0; index < 50; index++)
			files.set(
				`${dir}/test/t${index}.test.ts`,
				'import "../src/index.js";\nconst guide = "../../../docs/guide.md";\n',
			);
	}
	files.set("docs/guide.md", "# guide\n");
	files.set("docs/other.md", "# other\n");

	const counting = () => {
		let workspaceReads = 0;
		const lookups = new Map<string, number>();
		class CountedFiles extends Set<string> {
			override has(path: string): boolean {
				lookups.set(path, (lookups.get(path) ?? 0) + 1);
				return super.has(path);
			}
		}
		const workspaces = packages.map((dir) => ({
			get dir() {
				workspaceReads++;
				return dir;
			},
			name: `@t/${dir.slice(9)}`,
			dependencies: [],
		}));
		const tree: Repo = {
			files: new CountedFiles(files.keys()),
			read: (path) => files.get(path),
			workspaces,
		};
		return { tree, lookups, workspaceReads: () => workspaceReads };
	};

	it("finds a path's package without scanning every workspace", () => {
		const { tree, workspaceReads } = counting();
		const plan = scoped(planDependentTests(["docs/other.md"], tree));
		assert.deepEqual(plan, { full: [], subsets: {}, skipped: [] });
		assert.ok(workspaceReads() < 20_000, `${workspaceReads()} workspace reads`);
	});

	it("resolves a path many files name once", () => {
		const { tree, lookups } = counting();
		const plan = scoped(planDependentTests(["docs/guide.md"], tree));
		assert.equal(plan.full.length, 40);
		assert.ok((lookups.get("docs/guide.md") ?? 0) < 20, "docs/guide.md");
		assert.ok(
			(lookups.get("packages/p0/src/index.ts") ?? 0) < 10,
			"packages/p0/src/index.ts",
		);
	});
});

describe("planDependentTests", () => {
	it("runs only the dependent tests whose closure reaches a worker-only file", () => {
		assert.deepEqual(
			scoped(planDependentTests(["packages/lib/src/worker.ts"], repo)),
			{
				full: ["packages/lib", "packages/tool"],
				subsets: {
					"packages/app": ["test/computed.test.ts", "test/root.test.ts"],
				},
				skipped: ["packages/conf"],
			},
		);
	});

	it("follows an exported subpath, a spawned dist bin and a vitest config", () => {
		assert.deepEqual(
			scoped(planDependentTests(["packages/lib/src/client.ts"], repo)),
			{
				full: ["packages/conf", "packages/lib", "packages/tool"],
				subsets: {
					"packages/app": [
						"test/cli.test.ts",
						"test/computed.test.ts",
						"test/root.test.ts",
					],
				},
				skipped: [],
			},
		);
	});

	it("resolves an exports wildcard to the one file it names", () => {
		const plan = scoped(
			planDependentTests(["packages/lib/src/feat/a.ts"], repo),
		);
		assert.deepEqual(plan.subsets["packages/app"], [
			"test/computed.test.ts",
			"test/feat.test.ts",
		]);
	});

	it("counts a named program of another package as that file, not its imports", () => {
		const daemon = scoped(
			planDependentTests(["packages/lib/scripts/daemon.mts"], repo),
		);
		assert.deepEqual(daemon.subsets["packages/app"], [
			"test/cli.test.ts",
			"test/computed.test.ts",
		]);
	});

	it("follows a path literal into another package's directory", () => {
		const plan = scoped(
			planDependentTests(["packages/lib/fixtures/x.json"], repo),
		);
		assert.deepEqual(plan.subsets["packages/app"], [
			"test/computed.test.ts",
			"test/data.test.ts",
		]);
	});

	it("runs a test outside the changed packages only when it reaches the path", () => {
		assert.deepEqual(scoped(planDependentTests(["docs/guide.md"], repo)), {
			full: [],
			subsets: { "packages/none": ["test/x.test.ts"] },
			skipped: [],
		});
		assert.deepEqual(scoped(planDependentTests(["docs/other.md"], repo)), {
			full: [],
			subsets: {},
			skipped: [],
		});
	});

	it("runs a changed package whole even when only a test or a doc changed", () => {
		for (const changed of [
			"packages/app/test/pure.test.ts",
			"packages/conf/README.md",
		])
			assert.deepEqual(scoped(planDependentTests([changed], repo)).full, [
				changed.split("/").slice(0, 2).join("/"),
			]);
	});

	it("runs the whole workspace for a workspace-wide input or an empty diff", () => {
		assert.equal(planDependentTests(["pnpm-lock.yaml"], repo).mode, "all");
		assert.deepEqual(
			planDependentTests(
				["pnpm-lock.yaml", "packages/lib/src/worker.ts"],
				repo,
			),
			planDependentTests(["packages/lib/src/worker.ts"], repo),
		);
		assert.equal(planDependentTests([""], repo).mode, "all");
	});

	it("keeps a scripts-only root package.json edit scoped with a root reader", () => {
		const scriptsOnly = (path: string, side: "base" | "head") =>
			path === "package.json"
				? JSON.stringify({ scripts: { test: side } })
				: undefined;
		const plan = planDependentTests(
			["package.json", "docs/guide.md"],
			repo,
			scriptsOnly,
		);
		assert.equal(plan.mode, "scoped");
		assert.equal(
			planDependentTests(["package.json", "docs/guide.md"], repo).mode,
			"all",
		);
	});

	it("still widens for a root dependency edit with a root reader", () => {
		const dependencyEdit = (path: string, side: "base" | "head") =>
			path === "package.json"
				? JSON.stringify({ devDependencies: { tsx: side } })
				: undefined;
		assert.equal(
			planDependentTests(["package.json"], repo, dependencyEdit).mode,
			"all",
		);
	});
});

describe("exportTarget", () => {
	it("reads a string, a condition map, a subpath map and a wildcard", () => {
		assert.equal(exportTarget({ exports: "./dist/x.js" }, "."), "./dist/x.js");
		assert.equal(
			exportTarget({ exports: { types: "./a.d.ts", import: "./a.js" } }, "."),
			"./a.js",
		);
		assert.equal(
			exportTarget(
				{ exports: { "./c": { node: { default: "./c.js" } } } },
				"./c",
			),
			"./c.js",
		);
		assert.equal(
			exportTarget({ exports: { "./f/*.js": "./dist/f/*.js" } }, "./f/a/b.js"),
			"./dist/f/a/b.js",
		);
		assert.equal(
			exportTarget({ exports: { "./c": "./c.js" } }, "./d"),
			undefined,
		);
	});

	it("falls back to module or main without exports", () => {
		assert.equal(exportTarget({ main: "./m.js" }, "."), "./m.js");
		assert.equal(
			exportTarget({ module: "./e.js", main: "./m.js" }, "."),
			"./e.js",
		);
		assert.equal(exportTarget({}, "./deep/x.js"), "./deep/x.js");
	});
});

describe("planCommands", () => {
	it("passes the empty-suite option only when the package test script does not", () => {
		const commands = planCommands(
			{
				mode: "scoped",
				full: [],
				subsets: new Map([["packages/a", ["test/a.test.ts"]]]),
				vitestShards: new Map([["packages/b", { count: 2, indexes: [0] }]]),
				skipped: [],
			},
			[],
			"1",
			() => [],
			undefined,
			(dir) =>
				dir === "packages/a"
					? "vitest run test/ --passWithNoTests"
					: "vitest run test/",
		);
		assert.deepEqual(commands[0]?.slice(-1), ["test/a.test.ts"]);
		assert.equal(commands[0]?.includes("--passWithNoTests"), false);
		assert.deepEqual(commands[1]?.slice(-2), [
			"--passWithNoTests",
			"--shard=1/2",
		]);
		const reversed = planCommands(
			{
				mode: "scoped",
				full: [],
				subsets: new Map([["packages/a", ["test/a.test.ts"]]]),
				vitestShards: new Map([["packages/b", { count: 2, indexes: [0] }]]),
				skipped: [],
			},
			[],
			"1",
			() => [],
			undefined,
			(dir) =>
				dir === "packages/b" ? "vitest run --passWithNoTests" : undefined,
		);
		assert.equal(reversed[0]?.includes("--passWithNoTests"), true);
		assert.equal(reversed[1]?.includes("--passWithNoTests"), false);
	});

	const plan: TestPlan = {
		mode: "scoped",
		full: ["packages/lib"],
		subsets: new Map([["packages/app", ["test/a.test.ts", "test/b.test.ts"]]]),
		skipped: [],
	};

	const graph: TestGraph = (dirs) => {
		assert.deepEqual(dirs, ["packages/lib", "packages/app"]);
		return [
			{ taskId: "@t/lib#build", task: "build", directory: "packages/lib" },
			{ taskId: "@t/lib#test", task: "test", directory: "packages/lib" },
			{ taskId: "@t/app#build", task: "build", directory: "packages/app" },
			{ taskId: "@t/extra#build", task: "build", directory: "packages/extra" },
			{ taskId: "@t/app#test", task: "test", directory: "packages/app" },
		];
	};

	it("builds once from turbo's test graph, then runs each subset's test task alone", () => {
		assert.deepEqual(
			planCommands(plan, ["--anon-profile=p.json"], "1", graph),
			[
				[
					"exec",
					"turbo",
					"run",
					"@t/lib#build",
					"@t/lib#test",
					"@t/app#build",
					"@t/extra#build",
					"--continue",
					"--concurrency=1",
					"--anon-profile=p.json",
				],
				[
					"exec",
					"turbo",
					"run",
					"test",
					"--filter=./packages/app",
					"--only",
					"--concurrency=1",
					"--",
					"--passWithNoTests",
					"test/a.test.ts",
					"test/b.test.ts",
				],
			],
		);
	});

	it("runs whole suites alone as one test task, without reading the graph", () => {
		const unread: TestGraph = () => assert.fail("graph read");
		assert.deepEqual(
			planCommands(
				{
					mode: "scoped",
					full: ["packages/lib"],
					subsets: new Map(),
					skipped: [],
				},
				[],
				"1",
				unread,
			),
			[
				[
					"exec",
					"turbo",
					"run",
					"test",
					"--filter=./packages/lib",
					"--continue",
					"--concurrency=1",
				],
			],
		);
		assert.deepEqual(
			planCommands({ mode: "all", reason: "lockfile" }, [], "100%", unread),
			[["exec", "turbo", "run", "test", "--concurrency=100%"]],
		);
	});

	it("runs every build of the graph first at the build concurrency with the turbo arguments, then the same calls as before", () => {
		const withoutPass = planCommands(
			plan,
			["--anon-profile=p.json"],
			"1",
			graph,
		);
		assert.deepEqual(
			planCommands(plan, ["--anon-profile=p.json"], "1", graph, "4"),
			[
				[
					"exec",
					"turbo",
					"run",
					"@t/lib#build",
					"@t/app#build",
					"@t/extra#build",
					"--continue",
					"--concurrency=4",
					"--anon-profile=p.json",
				],
				...withoutPass,
			],
		);
	});

	it("reads the graph for whole suites only to list their builds", () => {
		const whole: TestPlan = {
			mode: "scoped",
			full: ["packages/lib"],
			subsets: new Map(),
			skipped: [],
		};
		assert.deepEqual(
			planCommands(
				whole,
				[],
				"1",
				(dirs) => {
					assert.deepEqual(dirs, ["packages/lib"]);
					return [
						{
							taskId: "@t/core#build",
							task: "build",
							directory: "packages/core/kernel",
						},
						{
							taskId: "@t/lib#build",
							task: "build",
							directory: "packages/lib",
						},
						{ taskId: "@t/lib#test", task: "test", directory: "packages/lib" },
					];
				},
				"3",
			),
			[
				[
					"exec",
					"turbo",
					"run",
					"@t/core#build",
					"@t/lib#build",
					"--continue",
					"--concurrency=3",
				],
				[
					"exec",
					"turbo",
					"run",
					"test",
					"--filter=./packages/lib",
					"--continue",
					"--concurrency=1",
				],
			],
		);
	});

	it("adds no build pass for a repo-wide plan, an empty plan or a graph without builds", () => {
		const unread: TestGraph = () => assert.fail("graph read");
		assert.deepEqual(
			planCommands({ mode: "all", reason: "lockfile" }, [], "1", unread, "4"),
			[["exec", "turbo", "run", "test", "--concurrency=1"]],
		);
		assert.deepEqual(
			planCommands(
				{ mode: "scoped", full: [], subsets: new Map(), skipped: [] },
				[],
				"1",
				unread,
				"4",
			),
			[],
		);
		assert.deepEqual(
			planCommands(
				{
					mode: "scoped",
					full: ["packages/lib"],
					subsets: new Map(),
					skipped: [],
				},
				[],
				"1",
				() => [
					{ taskId: "@t/lib#test", task: "test", directory: "packages/lib" },
				],
				"4",
			),
			[
				[
					"exec",
					"turbo",
					"run",
					"test",
					"--filter=./packages/lib",
					"--continue",
					"--concurrency=1",
				],
			],
		);
	});

	it("leaves builds in the test calls under turbo --affected", () => {
		const prior = process.env.HOBO_TURBO_USE_AFFECTED;
		process.env.HOBO_TURBO_USE_AFFECTED = "1";
		try {
			assert.deepEqual(
				planCommands(plan, [], "1", graph, "4"),
				planCommands(plan, [], "1", graph),
			);
		} finally {
			if (prior === undefined) delete process.env.HOBO_TURBO_USE_AFFECTED;
			else process.env.HOBO_TURBO_USE_AFFECTED = prior;
		}
	});

	it("the build-once call carries @hobo/cli#test's extra dependsOn from the real turbo graph", () => {
		const commands = planCommands(
			{
				mode: "scoped",
				full: [],
				subsets: new Map([["apps/cli", ["test/a.test.ts"]]]),
				skipped: [],
			},
			[],
			"1",
			turboTestGraph,
		);
		const build = commands[0] ?? [];
		assert.ok(build.includes("@hobo/bindles-hono#build"));
		assert.ok(build.includes("@hobo/cli#build"));
		assert.ok(!build.includes("@hobo/cli#test"));
		assert.ok(!build.includes("--"));
	});

	it("builds the hello-bindle adapter in the HoBo build closure", () => {
		const run = spawnSync(
			"pnpm",
			["exec", "turbo", "run", "build", "--filter=@hobo/cli", "--dry=json"],
			{ encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
		);
		assert.equal(run.status, 0, run.stderr);
		const tasks: unknown = JSON.parse(run.stdout).tasks;
		assert.ok(Array.isArray(tasks));
		const build = tasks.find((task) => task.taskId === "@hobo/cli#build");
		assert.ok(build && Array.isArray(build.dependencies));
		assert.ok(build.dependencies.includes("@hobo/bindles-hono#build"));
	});
});

describe("buildTaskConcurrency", () => {
	it("runs one build per CPU on a 16 GB hosted runner whose tests run one at a time", () => {
		assert.equal(buildTaskConcurrency({ cpuCount: 4, limitMb: 16_384 }), 4);
	});

	it("holds BUILD_TASK_MB per build after BUILD_RESERVE_MB", () => {
		assert.equal(
			buildTaskConcurrency({
				cpuCount: 32,
				limitMb: BUILD_RESERVE_MB + 5 * BUILD_TASK_MB + BUILD_TASK_MB - 1,
			}),
			5,
		);
		assert.equal(buildTaskConcurrency({ cpuCount: 16, limitMb: 6144 }), 5);
	});

	it("never drops below one build", () => {
		assert.equal(buildTaskConcurrency({ cpuCount: 8, limitMb: 512 }), 1);
		assert.equal(buildTaskConcurrency({ cpuCount: 0, limitMb: 16_384 }), 1);
	});
});

describe("the repository's own plans", { concurrency: true }, () => {
	let tree: Repo | undefined;
	const plan = (path: string) =>
		scoped(planDependentTests([path], (tree ??= readRepo())));

	const tiered = [
		"packages/identity/auth-md",
		"packages/core/claims",
		"packages/testing/conformance",
		"packages/providers/packs/framework",
		"packages/core/redaction",
		"packages/providers/cloud/aws",
		"packages/providers/cloud/browser-wasm",
		"packages/providers/cloud/kubernetes",
		"packages/providers/data/neon",
		"packages/providers/cloud/netlify",
		"packages/providers/data/prisma-postgres",
		"packages/providers/cloud/ttl-sh",
		"packages/providers/data/upstash",
		"packages/providers/cloud/vercel",
		"packages/manifest/recipes",
		"tools/redaction-test-harness",
	];
	const withTiered = (...others: string[]) => [...tiered, ...others].sort();

	const merging = [
		"packages/core/commands",
		"apps/cli",
		"packages/providers/cloud/aws-yard",
		"packages/providers/cloud/cloudflare-yard",
		"packages/providers/iac/alchemy",
		"packages/providers/iac/alchemy-rivet",
		"packages/providers/runners/agent37",
		"packages/identity/secret-store-claim",
		"packages/providers/secrets/claim-adapters",
	];
	for (const [path, full] of [
		["vitest.config.ts", withTiered(...merging)],
		["test/setup/hobo-test-homes.ts", withTiered(...merging)],
		["test/setup/isolate-hobo-home.ts", withTiered(...merging)],
	] as const)
		it(`runs the suites whose config reaches ${path}`, () => {
			const planned = plan(path);
			assert.deepEqual(
				planned,
				{ full, subsets: {}, skipped: [] },
				`a change to ${path} plans ${JSON.stringify(planned)}, and this case expects the whole suites ${JSON.stringify(full)} and nothing else. If a package's vitest config now merges the root config (or one stopped), or a test now reads ${path}, update the list for ${path} in this file; otherwise the planner's reach changed and that is the bug.`,
			);
		});

	it("runs a test that imports another package's source by relative path", () => {
		assert.ok(
			plan("packages/economics/broker/src/budget-signals.ts").subsets[
				"packages/ci/core"
			]?.includes("test/ci-routing.test.ts"),
		);
	});

	for (const dir of [
		"packages/core/kernel",
		"packages/core/commands",
		"packages/core/policy",
	])
		it(`runs the dependents of ${dir} when its manifest or tsconfig changes`, () => {
			const manifestOf = JSON.parse(
				(tree ??= readRepo()).read(`${dir}/package.json`) ?? "{}",
			);
			const entry = exportTarget(manifestOf, ".") ?? "";
			const source = `${dir}/${entry.replace(/^\.\/dist\//u, "src/").replace(/\.js$/u, ".ts")}`;
			assert.ok(tree.files.has(source), source);
			const byEntry = plan(source);
			assert.ok(byEntry.full.length + Object.keys(byEntry.subsets).length > 1);
			for (const input of [`${dir}/package.json`, `${dir}/tsconfig.json`]) {
				const byInput = plan(input);
				for (const whole of byEntry.full)
					assert.ok(byInput.full.includes(whole), `${input}: ${whole}`);
				for (const [pkg, files] of Object.entries(byEntry.subsets))
					for (const file of files)
						assert.ok(
							byInput.full.includes(pkg) ||
								byInput.subsets[pkg]?.includes(file),
							`${input}: ${pkg}/${file}`,
						);
			}
		});

	it("plans a generated @hobo/core leaf by what imports it, not by core's `./`", () => {
		const leaf = "packages/core/kernel/src/_generated/actor_host_port_pb.ts";
		const repo = (tree ??= readRepo());
		assert.ok(
			repo.files.has(leaf),
			`${leaf} is gone: use another generated file of @hobo/core that none of its modules imports`,
		);
		const { reaches } = createWalker(repo);
		const through = [...repo.files]
			.filter(
				(file) =>
					file.startsWith("packages/core/kernel/src/") &&
					file !== leaf &&
					reaches(file, new Set([leaf]), true) === leaf,
			)
			.sort();
		assert.deepEqual(
			through,
			[],
			`these modules of @hobo/core reach ${leaf}: ${through.join(", ")}. If one now imports it, the file is no longer a leaf: list its importers here or use another leaf. If none does, a string literal is read as a path again (the bare \`./\` edge).`,
		);
		const { full, skipped } = plan(leaf);
		assert.ok(full.includes("packages/core/kernel"));
		for (const dir of [
			"packages/economics/broker",
			"packages/core/contracts",
			"packages/data/events",
		])
			assert.ok(
				skipped.includes(dir),
				`${dir} is not skipped for a change to ${leaf}. If one of its tests now reaches that file, or the walk gives up on one (a computed import(), a literal naming a directory that holds packages), name another dependent that only imports @hobo/core; otherwise importing @hobo/core selects every dependent again.`,
			);
	});
});
