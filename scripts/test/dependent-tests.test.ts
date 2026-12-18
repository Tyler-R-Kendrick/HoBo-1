import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import * as fc from "fast-check";
import {
	BUILD_RESERVE_MB,
	BUILD_TASK_MB,
	batchWorkspaceBuild,
	buildTaskConcurrency,
	createWalker,
	exportTarget,
	planCommands,
	planDependentTests,
	planHasWorkspaceWork,
	planShardCount,
	planShardCountBalanced,
	planUnitLoadSeconds,
	queueWorkspaceTests,
	type Repo,
	readRepo,
	shardTestPlan,
	sharedWorkspaceCommands,
	type TestGraph,
	type TestPlan,
	turboTestGraph,
	vitestShardsForUnit,
	workspaceTestsNeedChromium,
} from "../ci/dependent-tests.mts";
import { loadWorkspaceDurations } from "../ci/workspace-test-durations.mts";
import {
	isManualVerificationTest,
	isManualVerificationWorkspace,
} from "../lib/manual-verification-tests.mts";
import { gitEnvironment } from "../lib/pins-git-core.ts";

it("installs Chromium for selected browser tests and whole browser suites", () => {
	const plan: TestPlan = {
		mode: "scoped",
		full: ["packages/internal/runtime/core"],
		subsets: new Map(),
		skipped: [],
	};
	assert.equal(workspaceTestsNeedChromium(plan), false);
	assert.equal(
		workspaceTestsNeedChromium({
			...plan,
			subsets: new Map([["apps/cli", ["test/cd-topology-files.test.ts"]]]),
		}),
		false,
	);
	assert.equal(
		workspaceTestsNeedChromium({
			...plan,
			subsets: new Map([
				["apps/cli", ["test/mcp-store-choice-visual.test.ts"]],
			]),
		}),
		true,
	);
	assert.equal(
		workspaceTestsNeedChromium({
			...plan,
			full: ["packages/internal/providers/data/wasm-sqlite"],
		}),
		true,
	);
	assert.equal(
		workspaceTestsNeedChromium({ mode: "all", reason: "unresolved scope" }),
		true,
	);
});

describe("parallel workspace shards", () => {
	const plan = (file: string): TestPlan => ({
		mode: "scoped",
		full: [],
		subsets: new Map([["packages/lib", [file]]]),
		skipped: [],
	});
	const graph: TestGraph = () => [
		{
			taskId: "@t/lib#build",
			task: "build",
			directory: "packages/lib",
			dependencies: [],
		},
		{
			taskId: "@t/lib#test",
			task: "test",
			directory: "packages/lib",
			dependencies: ["@t/lib#build"],
		},
	];
	it("credits only executable full suites, never a file selection or a Vitest slice", () => {
		const dir = "packages/lib";
		const full: TestPlan = {
			mode: "scoped",
			full: [dir],
			subsets: new Map(),
			skipped: [],
		};
		const tasks: TestGraph = () =>
			graph([]).map((t) => ({ ...t, command: "vitest run" }));
		const sliced: TestPlan = {
			...full,
			full: [],
			vitestShards: new Map([[dir, { count: 2, indexes: [1] }]]),
		};
		const commands = sharedWorkspaceCommands(
			[full, plan("x.test.ts"), sliced],
			tasks,
			"4",
		);
		assert.deepEqual(
			commands?.tests.map((group) => group.map((t) => t.wholeSuite)),
			[["@t/lib"], [undefined], [undefined]],
		);
		assert.equal(
			sharedWorkspaceCommands(
				[full],
				() => graph([]).map((t) => ({ ...t, command: "<NONEXISTENT>" })),
				"4",
			)?.tests[0]?.length,
			0,
		);
	});
	it("batches confirmed cold graphs even with unrelated local archives", () => {
		const worker = { HOBO_CI_PART: "0" };
		assert.ok(batchWorkspaceBuild(3, 3, worker));
		assert.ok(batchWorkspaceBuild(3, 3, { HOBO_CI_BATCH_BUILD: "1" }));
		assert.ok(!batchWorkspaceBuild(3, 2, worker));
		assert.ok(
			!batchWorkspaceBuild(3, 3, {
				...worker,
				TURBO_CACHE: "local:rw,remote:r",
			}),
		);
		assert.ok(!batchWorkspaceBuild(3, 3, {}));
		assert.ok(!batchWorkspaceBuild(0, 0, worker));
	});
	it("counts only confirmed build misses, independently of test cache state", () => {
		for (const cacheMiss of [true, false, undefined]) {
			const tasks: TestGraph = () =>
				graph([]).map((t) =>
					t.task === "test"
						? { ...t, cacheMiss: true }
						: cacheMiss === undefined
							? t
							: { ...t, cacheMiss },
				);
			const shared = sharedWorkspaceCommands([plan("a.test.ts")], tasks, "4");
			assert.equal(shared?.buildMisses, cacheMiss ? 1 : 0);
		}
	});
	it("builds the union once and preserves the file list of each shard", () => {
		const commands = sharedWorkspaceCommands(
			[plan("a.test.ts"), plan("b.test.ts")],
			graph,
			"4",
		);
		assert.deepEqual(commands?.build, [
			"exec",
			"turbo",
			"run",
			"@t/lib#build",
			"--concurrency=4",
		]);
		for (const [index, file] of ["a.test.ts", "b.test.ts"].entries()) {
			const command: readonly string[] =
				commands?.tests[index]?.[0]?.args ?? [];
			assert.ok(command.includes("--only"));
			assert.ok(command.includes("--cache=local:,remote:"));
			assert.equal(command.at(-1), file);
			assert.ok(!command.includes("@t/lib#build"));
		}
	});
	it("runs the Rivet composition suite exclusively while shard commands share one checkout", () => {
		const dir = "tools/rivet-composition";
		const spec: TestPlan = {
			mode: "scoped",
			full: [dir],
			subsets: new Map(),
			skipped: [],
		};
		const tasks: TestGraph = () =>
			graph([]).map((t) => ({ ...t, directory: dir, command: "vitest run" }));
		const commands = sharedWorkspaceCommands([spec], tasks, "4");
		assert.equal(commands?.tests[0]?.[0]?.exclusive, true);
		assert.ok(commands?.tests[0]?.[0]?.args.includes("--no-file-parallelism"));
		const regular = sharedWorkspaceCommands([plan("a.test.ts")], graph, "4");
		assert.equal(regular?.tests[0]?.[0]?.exclusive, false);
	});
	it("prewarms Wasmtime only for a reachable runtime or an unknown build", () => {
		const spec = plan("x.test.ts");
		const regular = sharedWorkspaceCommands([spec], graph, "4");
		assert.equal(regular?.tests[0]?.[0]?.warmWasmtime, false);
		const [build, test] = graph([]);
		assert.ok(build && test);
		const wasm = {
			...build,
			taskId: "@hobo/runtime-wasm#build",
			directory: "packages/internal/runtime/wasm",
		};
		const transitive = sharedWorkspaceCommands(
			[spec],
			() => [wasm, { ...build, dependencies: [wasm.taskId] }, test],
			"4",
		);
		assert.equal(transitive?.tests[0]?.[0]?.warmWasmtime, true);
		const unknown = sharedWorkspaceCommands(
			[spec],
			() => [{ ...test, dependencies: [] }],
			"4",
		);
		assert.equal(unknown?.tests[0]?.[0]?.warmWasmtime, true);
		assert.equal(
			sharedWorkspaceCommands([spec], () => [test], "4"),
			undefined,
		);
	});
	it("queues a measured slow file first without adding workspace test commands", () => {
		const commands = sharedWorkspaceCommands(
			[plan("a.test.ts"), plan("slow.test.ts")],
			graph,
			"4",
			{
				defaultSeconds: 6,
				seconds: new Map(),
				queueMinimums: new Map([["packages/lib/slow.test.ts", 100]]),
			},
		);
		assert.ok(commands);
		const queue = queueWorkspaceTests(commands.tests, [0, 1]);
		assert.deepEqual(
			queue.map((item) => [item.shard, item.args.at(-1)]),
			[
				[1, "slow.test.ts"],
				[0, "a.test.ts"],
			],
		);
	});
	it("runs a large Alchemy Rivet subset as four native Vitest shards over one build", () => {
		const dir = "packages/internal/providers/iac/alchemy-rivet";
		const repo = readRepo();
		const files = [...repo.files]
			.filter(
				(file) => file.startsWith(`${dir}/test/`) && file.endsWith(".test.ts"),
			)
			.map((file) => file.slice(dir.length + 1));
		const plan: TestPlan = {
			mode: "scoped",
			full: [],
			subsets: new Map([[dir, files]]),
			skipped: [],
		};
		const durations = loadWorkspaceDurations();
		const shards = Array.from({ length: 4 }, (_, index) =>
			shardTestPlan(
				plan,
				repo.workspaces,
				index,
				4,
				durations,
				undefined,
				repo,
			),
		);
		const packageGraph: TestGraph = () => [
			{
				taskId: "@hobo/iac-alchemy-rivet#build",
				task: "build",
				directory: dir,
				dependencies: [],
			},
			{
				taskId: "@hobo/iac-alchemy-rivet#test",
				task: "test",
				directory: dir,
				dependencies: ["@hobo/iac-alchemy-rivet#build"],
			},
		];
		let reads = 0;
		const commands = sharedWorkspaceCommands(
			shards,
			(dirs) => {
				assert.deepEqual(dirs, [dir]);
				reads++;
				return packageGraph(dirs);
			},
			"4",
			durations,
			repo,
		);
		assert.ok(commands);
		assert.deepEqual(
			commands.build.filter((arg) => arg.endsWith("#build")),
			["@hobo/iac-alchemy-rivet#build"],
		);
		assert.equal(commands.tests.flat().length, 4);
		assert.equal(reads, 1);
		for (const [index, command] of commands.tests.flat().entries()) {
			assert.ok(command.args.includes(`--shard=${index + 1}/4`));
			assert.ok(
				command.args.includes(
					"--config=../../../../scripts/ci/rivet-vitest-shard.config.ts",
				),
			);
			assert.ok(command.args.includes("--cache=local:,remote:"));
			assert.deepEqual(command.args.slice(-files.length), files);
		}
	});

	it("reuses only completed pricing coverage and preserves consumers and their builds", () => {
		const rivet = "packages/internal/providers/iac/alchemy-rivet";
		const other = "packages/internal/providers/runtime/rivet";
		const composition = "tools/rivet-composition";
		const current: TestPlan = {
			mode: "scoped",
			full: [rivet, other, composition],
			subsets: new Map(),
			skipped: [],
		};
		const tasks: TestGraph = (dirs) => [
			{
				taskId: "@t/rivet#build",
				task: "build",
				directory: rivet,
				dependencies: [],
			},
			...dirs.map((directory) => ({
				taskId: `${directory}#test`,
				task: "test",
				directory,
				dependencies: ["@t/rivet#build"],
			})),
		];
		for (const covered of [false, true]) {
			const commands = sharedWorkspaceCommands(
				[current, plan("a.test.ts")],
				tasks,
				"4",
				undefined,
				undefined,
				covered,
			);
			assert.ok(commands);
			assert.ok(commands.build.includes("@t/rivet#build"));
			assert.deepEqual(
				commands.tests.map((group) =>
					group.map((item) =>
						item.args.find((arg) => arg.startsWith("--filter=")),
					),
				),
				[
					(covered ? [other, composition] : [rivet, other, composition]).map(
						(dir) => `--filter=./${dir}`,
					),
					["--filter=./packages/lib"],
				],
			);
		}
		assert.equal(
			sharedWorkspaceCommands([current], () => tasks([other]), "4"),
			undefined,
		);
	});

	it("dispatches each command once and prioritizes long commands across shards", () => {
		fc.assert(
			fc.property(
				fc.array(fc.array(fc.integer({ min: 1, max: 500 })), {
					minLength: 2,
					maxLength: 8,
				}),
				(weights) => {
					const shards = weights.map((_, index) => index * 2);
					const commands = weights.map((entries, shard) =>
						entries.map((seconds, position) => ({
							args: [`${shard}:${position}`],
							seconds,
						})),
					);
					const queue = queueWorkspaceTests(commands, shards);
					assert.deepEqual(
						queue.map(({ seconds }) => seconds),
						weights.flat().sort((a, b) => b - a),
					);
					const identity = (item: {
						shard: number | undefined;
						position: number;
						args: readonly string[];
					}) => `${item.shard}/${item.position}/${item.args[0]}`;
					assert.deepEqual(
						queue.map(identity).sort(),
						commands
							.flatMap((group, index) =>
								group.map(({ args }, position) =>
									identity({ shard: shards[index], position, args }),
								),
							)
							.sort(),
					);
				},
			),
		);
	});

	it("builds once for a serial plan that only runs test subsets", () => {
		const commands = planCommands(plan("a.test.ts"), [], "1", graph, "1");
		assert.equal(commands.length, 2);
		assert.equal(
			commands.filter((args) => args.includes("@t/lib#build")).length,
			1,
		);
		assert.ok(commands[1]?.includes("--only"));
		assert.equal(commands[1]?.at(-1), "a.test.ts");
	});
	it("keeps the normal scheduler when a test requires another test task", () => {
		const [build, test] = graph([]);
		assert.ok(build && test);
		assert.equal(
			sharedWorkspaceCommands(
				[plan("a.test.ts")],
				() => [build, { ...test, dependencies: ["@t/extra#test"] }],
				"4",
			),
			undefined,
		);
	});
	it("keeps each whole suite in a separately dispatchable command", () => {
		const current: TestPlan = {
			mode: "scoped",
			full: ["apps/a", "apps/b"],
			subsets: new Map(),
			skipped: [],
		};
		const tasks = current.full.map((directory) => ({
			taskId: `${directory}#test`,
			task: "test",
			directory,
			dependencies: [],
		}));
		const durations = {
			defaultSeconds: 6,
			seconds: new Map([
				["apps/a", 10],
				["apps/b", 90],
			]),
		};
		const shared = sharedWorkspaceCommands(
			[current],
			() => tasks,
			"4",
			durations,
		);
		assert.ok(shared);
		assert.deepEqual(
			queueWorkspaceTests(shared.tests, [0]).map(({ args, seconds }) => [
				args.find((arg) => arg.startsWith("--filter=")),
				seconds,
			]),
			[
				["--filter=./apps/b", 90],
				["--filter=./apps/a", 10],
			],
		);
		assert.equal(
			sharedWorkspaceCommands(
				[current],
				() => tasks.map((task) => ({ ...task, directory: "apps/a" })),
				"4",
				durations,
			),
			undefined,
		);
	});
	const runNativeShards = (
		workers: number,
		context: TestContext,
		count: number,
	) => {
		const directory = mkdtempSync(join(tmpdir(), "hobo-native-shards-"));
		context.after(() => rmSync(directory, { recursive: true, force: true }));
		const cwd = join(directory, "workspace");
		const scratch = join(directory, "incomplete-checkout", "scratch");
		mkdirSync(join(dirname(scratch), ".git"), { recursive: true });
		mkdirSync(scratch);
		const write = (path: string, value: string) => {
			const target = join(cwd, path);
			mkdirSync(dirname(target), { recursive: true });
			writeFileSync(target, value);
		};
		const planner = fileURLToPath(
			new URL("../ci/dependent-tests.mts", import.meta.url),
		);
		const toolPath = fileURLToPath(
			new URL("../../node_modules/.bin/", import.meta.url),
		);
		const env = {
			...gitEnvironment(),
			PATH: `${toolPath}${delimiter}${process.env.PATH}`,
			HOBO_CI_BATCH_BUILD: "0",
			HOBO_TURBO_INVOKER: "pnpm",
			HOBO_TURBO_USE_AFFECTED: "0",
			HOBO_TEST_MAX_WORKERS: String(workers),
			LANE_TMP: scratch,
			TMPDIR: scratch,
			TURBO_CACHE_DIR: join(directory, "turbo-cache"),
			npm_config_store_dir: join(directory, "store"),
		};
		const run = (
			command: string,
			args: string[],
			fixtureMode = workers === 1 ? "serial" : "parallel",
		) =>
			spawnSync(command, args, {
				cwd,
				env: { ...env, FIXTURE_MODE: fixtureMode },
				encoding: "utf8",
				input: "",
				timeout: 50_000,
			});
		const succeeded = (result: ReturnType<typeof run>) =>
			assert.equal(
				result.status,
				0,
				`${result.error ?? ""}\n${result.stdout}\n${result.stderr}`,
			);
		const realPnpm = spawnSync("which", ["pnpm"], {
			env,
			encoding: "utf8",
		}).stdout.trim();
		assert.ok(realPnpm);
		const bin = join(directory, "bin");
		mkdirSync(bin);
		const graphCalls = join(directory, "whole-graph-calls");
		writeFileSync(
			join(bin, "pnpm"),
			`#!/usr/bin/env bash
if [[ "$*" == 'exec turbo run test --dry=json' ]]; then printf 'whole graph\\n' >> "${graphCalls}"; fi
exec "${realPnpm}" "$@"
`,
			{ mode: 0o755 },
		);
		env.PATH = `${bin}${delimiter}${env.PATH}`;
		const { packageManager } = JSON.parse(
			readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
		);
		write(
			"package.json",
			JSON.stringify({
				name: "shard-fixture",
				private: true,
				packageManager,
			}),
		);
		write("pnpm-workspace.yaml", "packages:\n  - 'apps/*'\n  - 'packages/*'\n");
		write(".gitignore", ".turbo/\nnode_modules/\ndist/\n*.fixture-log\n");
		write(
			"turbo.json",
			JSON.stringify({
				globalPassThroughEnv: [
					"FIXTURE_MODE",
					"TMPDIR",
					"TMP",
					"TEMP",
					"XDG_STATE_HOME",
					"XDG_CONFIG_HOME",
				],
				tasks: {
					build: { outputs: ["dist/**"] },
					test: { dependsOn: ["^build"] },
				},
			}),
		);
		write(
			"packages/lib/package.json",
			JSON.stringify({
				name: "lib",
				version: "1.0.0",
				scripts: { build: "node build.mjs" },
			}),
		);
		write("packages/lib/input", "old");
		write(
			"packages/lib/build.mjs",
			`import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
const value = readFileSync("input", "utf8");
appendFileSync("../../build.fixture-log", value + "\\n");
if (value === "broken") process.exit(1);
mkdirSync("dist", { recursive: true });
writeFileSync("dist/value", value);
`,
		);
		for (const [app, other] of [
			["a", "b"],
			["b", "a"],
		]) {
			write(
				`apps/${app}/package.json`,
				JSON.stringify({
					name: app,
					version: "1.0.0",
					scripts: { test: "node worker.test.mjs" },
					dependencies: { lib: "workspace:*" },
				}),
			);
			write(
				`apps/${app}/worker.test.mjs`,
				`import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout } from "node:timers/promises";
const built = readFileSync("../../packages/lib/dist/value", "utf8");
if (process.env.FIXTURE_MODE === "seed") {
  assert.equal(built, "old");
  process.exit(0);
}
assert.equal(built, "new");
const scratch = process.env.TMPDIR;
assert.equal(process.env.TMP, scratch);
assert.equal(process.env.TEMP, scratch);
assert.ok(Buffer.byteLength(scratch) <= 37);
assert.equal(process.env.XDG_STATE_HOME, join(scratch, "state"));
assert.equal(process.env.XDG_CONFIG_HOME, join(scratch, "config"));
for (let dir = scratch; dir !== dirname(dir); dir = dirname(dir)) assert.ok(!existsSync(join(dir, ".git")), dir);
assert.equal(spawnSync("git", ["-C", scratch, "rev-parse", "--git-dir"]).status, 128);
appendFileSync("../../${app}.fixture-log", scratch + "\\n");
if (process.env.FIXTURE_MODE === "parallel") {
  for (let i = 0; i < 200 && !existsSync("../../${other}.fixture-log"); i++) await setTimeout(25);
  assert.notEqual(readFileSync("../../${other}.fixture-log", "utf8").trim(), scratch);
}
`,
			);
		}
		succeeded(run("git", ["init", "-q"]));
		succeeded(
			run("pnpm", [
				"install",
				"--lockfile-only",
				"--offline",
				"--ignore-scripts",
			]),
		);
		succeeded(run("git", ["add", "."]));
		succeeded(
			run("git", [
				"-c",
				"user.name=Fixture",
				"-c",
				"user.email=fixture@example.invalid",
				"-c",
				"core.hooksPath=/dev/null",
				"commit",
				"-qm",
				"fixture",
			]),
		);
		const turbo = ["exec", "turbo", "run"];
		succeeded(run("pnpm", [...turbo, "lib#build"]));
		for (const app of ["a", "b"])
			succeeded(
				run(
					"pnpm",
					[
						...turbo,
						"test",
						`--filter=./apps/${app}`,
						"--continue",
						"--only",
						"--concurrency=1",
						"--cache=local:rw",
					],
					"seed",
				),
			);
		write("packages/lib/input", "new");
		const stale = run("pnpm", [
			...turbo,
			"test",
			"--filter=./apps/a",
			"--continue",
			"--only",
			"--concurrency=1",
			"--cache=local:rw",
		]);
		succeeded(stale);
		assert.match(stale.stdout, /cache hit/u);
		assert.equal(existsSync(join(cwd, "a.fixture-log")), false);
		const command = [
			planner,
			count === 1 ? "--parallel-shards=0/1" : "--parallel-shards=0,1/2",
		];
		const shards = run(process.execPath, command);
		succeeded(shards);
		assert.equal(readFileSync(graphCalls, "utf8"), "whole graph\n");
		assert.ok(
			shards.stdout.includes(
				`Running 2 commands from ${count} workspace shards with ${workers} concurrent workers`,
			),
		);
		assert.equal(
			readFileSync(join(cwd, "build.fixture-log"), "utf8"),
			"old\nnew\n",
		);
		const a = readFileSync(join(cwd, "a.fixture-log"), "utf8").trim();
		const b = readFileSync(join(cwd, "b.fixture-log"), "utf8").trim();
		assert.notEqual(a, b);
		assert.ok(!existsSync(a) && !existsSync(b));
		write("packages/lib/input", "broken");
		const failed = run(process.execPath, command);
		assert.equal(failed.status, 1, failed.stdout + failed.stderr);
		assert.doesNotMatch(failed.stdout, /concurrent workers/u);
		assert.equal(
			readFileSync(join(cwd, "build.fixture-log"), "utf8"),
			"old\nnew\nbroken\n",
		);
		assert.equal(readFileSync(join(cwd, "a.fixture-log"), "utf8"), `${a}\n`);
		assert.equal(readFileSync(join(cwd, "b.fixture-log"), "utf8"), `${b}\n`);
	};
	for (const [workers, count] of [
		[1, 2],
		[2, 2],
		[2, 1],
	] as const)
		it(
			`runs two native Turbo tests in ${count} shard(s) from one build with ${workers} worker(s) and isolated scratch`,
			{
				skip: availableParallelism() < workers,
				timeout: 60_000,
			},
			(context) => runNativeShards(workers, context, count),
		);
});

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

describe("workspace inputs excluded from exported builds", () => {
	const aws = "packages/internal/providers/cloud/aws-yard";
	const pricing = "packages/internal/economics/pricing";
	const awsTest = `${aws}/test/aws-budget-emulator.test.ts`;
	const pricingReadme = `${pricing}/README.md`;
	const fixture: Repo = {
		...repo,
		laneGlobs: [
			"packages/internal/providers/cloud/*",
			"packages/internal/economics/*",
			"packages/*",
		],
		workspaces: [
			{ dir: aws, name: "@t/aws", dependencies: [] },
			{ dir: pricing, name: "@t/pricing", dependencies: [] },
			{
				dir: "packages/consumer",
				name: "@t/consumer",
				dependencies: ["@t/aws", "@t/pricing"],
			},
		],
	};
	const sample = (consumer: string, config = "export default {};") =>
		extend(fixture, {
			[`${aws}/package.json`]: manifest("@t/aws", "vitest run"),
			[`${aws}/src/runtime.ts`]: "export const runtime = true;",
			[awsTest]: 'import "./helper.js";',
			[`${aws}/test/helper.ts`]: "export {};",
			[`${aws}/test/unrelated.test.ts`]: "export {};",
			[`${pricing}/package.json`]: manifest("@t/pricing", "vitest run"),
			[pricingReadme]: "# Pricing",
			[`${pricing}/test/guide.test.ts`]: 'const readme = "../README.md";',
			[`${pricing}/test/unrelated.test.ts`]: "export {};",
			"packages/consumer/package.json": manifest(
				"@t/consumer",
				"pnpm run prepare && vitest run",
			),
			"packages/consumer/test/consumer.test.ts": consumer,
			"packages/consumer/vitest.config.ts": config,
		});

	it("runs the full yard on its own Vitest config and preserves direct readers", () => {
		const config = `${aws}/vitest.config.ts`;
		for (const reads of [false, true]) {
			const tree = extend(
				sample(reads ? JSON.stringify(config) : "await import(name);"),
				{ [config]: "export default {};" },
			);
			const plan = scoped(planDependentTests([config], tree));
			assert.ok(plan.full.includes(aws));
			assert.equal(plan.full.includes("packages/consumer"), reads);
		}
	});

	it("runs the changed AWS test and the pricing documentation reader", () => {
		const selected = scoped(
			planDependentTests([awsTest, pricingReadme], sample("export {};")),
		);
		assert.deepEqual(selected.full, []);
		assert.deepEqual(selected.subsets, {
			[aws]: ["test/aws-budget-emulator.test.ts"],
			[pricing]: ["test/guide.test.ts"],
		});
	});

	it("keeps external test and config readers even with a nonstandard test command", () => {
		const consumer = "packages/consumer";
		for (const testRepo of [
			sample(`const input = "${awsTest}";`),
			sample("export {};", `const input = "${pricingReadme}";`),
		]) {
			assert.ok(
				scoped(
					planDependentTests([awsTest, pricingReadme], testRepo),
				).full.includes(consumer),
			);
		}
	});

	it("keeps conservative downstream selection for source, support, and deleted files", () => {
		const tree = sample("await import(name);");
		for (const path of [`${aws}/src/runtime.ts`, `${aws}/test/helper.ts`]) {
			assert.ok(
				scoped(planDependentTests([path], tree)).full.includes(
					"packages/consumer",
				),
			);
		}
		const withoutAwsTest = {
			...tree,
			files: new Set([...tree.files].filter((path) => path !== awsTest)),
		};
		assert.ok(
			scoped(planDependentTests([awsTest], withoutAwsTest)).full.includes(
				"packages/consumer",
			),
		);
		const unreadableAwsTest = {
			...tree,
			read: (path: string) => (path === awsTest ? undefined : tree.read(path)),
		};
		assert.ok(
			scoped(planDependentTests([awsTest], unreadableAwsTest)).full.includes(
				"packages/consumer",
			),
		);
	});

	it("selects provider tests and shared Rivet fixture readers without pulling in unrelated live tests", () => {
		const rivet = "packages/internal/providers/runtime/rivet";
		const alchemy = "packages/internal/providers/iac/alchemy-rivet";
		const shared = `${rivet}/test/fixtures/durable-topic-bus-conformance.ts`;
		const tree = extend(
			{
				...fixture,
				laneGlobs: [
					"packages/internal/providers/runtime/*",
					"packages/internal/providers/iac/*",
				],
				workspaces: [
					{ dir: rivet, name: "@t/rivet", dependencies: [] },
					{ dir: alchemy, name: "@t/alchemy", dependencies: ["@t/rivet"] },
				],
			},
			{
				[`${rivet}/package.json`]: manifest("@t/rivet", "vitest run"),
				[`${alchemy}/package.json`]: manifest("@t/alchemy", "vitest run"),
				[shared]: "export {};",
				[`${rivet}/test/bus.test.ts`]:
					'import "./fixtures/durable-topic-bus-conformance.js";',
				[`${rivet}/test/other.test.ts`]: "export {};",
				[`${alchemy}/test/live.test.ts`]: 'import "@t/rivet/opaque";',
				[`${alchemy}/test/bus.test.ts`]:
					'import "../../../runtime/rivet/test/fixtures/durable-topic-bus-conformance.js";',
				[`${alchemy}/test/report.test.ts`]: "export {};",
			},
		);
		const planned = scoped(
			planDependentTests([shared, `${alchemy}/test/report.test.ts`], tree),
		);
		assert.deepEqual(planned.full, []);
		assert.deepEqual(planned.subsets, {
			[rivet]: ["test/bus.test.ts"],
			[alchemy]: ["test/bus.test.ts", "test/report.test.ts"],
		});
	});

	it("selects CLI test files and their readers without testing every CLI consumer", () => {
		const cli = "apps/cli";
		const changedSpec = `${cli}/test/subdir/changed.test.ts`;
		const tree = extend(
			{
				...fixture,
				workspaces: [
					{ name: "@t/cli", dir: cli, dependencies: [] },
					{
						name: "@t/consumer",
						dir: "packages/consumer",
						dependencies: ["@t/cli"],
					},
				],
			},
			{
				[`${cli}/package.json`]: manifest("@t/cli", "vitest run"),
				[changedSpec]: "export {};",
				[`${cli}/test/unrelated.test.ts`]: "export {};",
				"packages/consumer/package.json": manifest(
					"@t/consumer",
					"pnpm run prepare && vitest run",
				),
				"packages/consumer/test/unrelated.test.ts": 'import "@t/cli";',
			},
		);
		const helper = "apps/cli/test/support/fleet-fakes.ts";
		const fixtureChange = extend(tree, {
			[helper]: "export {};",
			[changedSpec]: 'import "../support/fleet-fakes.js";',
		});
		const affected = scoped(planDependentTests([helper], fixtureChange));
		assert.deepEqual(affected.full, []);
		assert.deepEqual(affected.subsets, {
			[cli]: ["test/subdir/changed.test.ts"],
		});
		for (const input of [
			helper,
			"apps/cli/test/support/isolated-test-files.ts",
		]) {
			assert.ok(scoped(planDependentTests([input], tree)).full.includes(cli));
		}
		const selected = scoped(planDependentTests([changedSpec], tree));
		assert.deepEqual(selected.full, []);
		assert.deepEqual(selected.subsets, {
			[cli]: ["test/subdir/changed.test.ts"],
		});
		const withReader = extend(tree, {
			"packages/consumer/test/reader.test.ts": `const input = "${changedSpec}";`,
		});
		assert.deepEqual(
			scoped(planDependentTests([changedSpec], withReader)).full,
			["packages/consumer"],
		);
	});
});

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
				full: ["packages/internal/ci/core"],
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
	it("keeps CI publishing policy manual and provider build changes in scope", () => {
		const dir = "packages/internal/providers/ci/gh-actions";
		const publisher = `${dir}/deploy/ci-runner/deps/publish-deps.sh`;
		const repo = readRepo();
		const scoped = planDependentTests(
			[publisher, `${dir}/deploy/ci-runner/README.md`],
			repo,
		);
		assert.equal(scoped.mode, "scoped");
		assert.ok(!scoped.full.includes(dir));
		assert.ok(!scoped.subsets.has("apps/cli"));
		const readers = scoped.subsets.get(dir);
		assert.ok(readers?.includes("test/deployment.test.ts"));
		assert.ok(readers?.includes("test/main-gate-image-wait.test.ts"));
		assert.ok(
			isManualVerificationTest("scripts/test/deps-image-scope.test.ts"),
		);
		const mixed = planDependentTests(
			[publisher, publisher.replace("publish-deps", "build-deps")],
			repo,
		);
		assert.equal(mixed.mode, "scoped");
		assert.ok(mixed.full.includes(dir));
	});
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
	it("carries every automatic workspace suite in exactly one shard", () => {
		const tasks = turboTestGraph([]);
		const tested = [
			...new Set(
				tasks
					.filter(
						(task) =>
							task.task === "test" &&
							!isManualVerificationWorkspace(task.directory),
					)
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

	it("uses spare slots across paired runners without changing CLI file ownership", () => {
		const files = Array.from(
			{ length: 12 },
			(_, i) => `test/h${i + 1}.test.ts`,
		);
		const expanded = extend(
			heavy,
			Object.fromEntries(files.map((file) => [`apps/cli/${file}`, ""])),
		);
		const fast = { defaultSeconds: 1, seconds: new Map([["apps/cli", 310]]) };
		for (const [count, selected, expected] of [
			[4, 12, 8],
			[6, 7, 6],
			[8, 5, 3],
			[2, 12, 4],
		] as const) {
			const subset = {
				...plan,
				full: [],
				subsets: new Map([["apps/cli", files.slice(0, selected)]]),
			};
			const seen = Array.from({ length: count }, (_, i) => {
				const part = shardTestPlan(
					subset,
					expanded.workspaces,
					i,
					count,
					fast,
					undefined,
					expanded,
				);
				assert.equal(part.mode, "scoped");
				if (part.mode !== "scoped") return [];
				const slice = part.vitestShards?.get("apps/cli");
				if (!slice) return [];
				assert.deepEqual(
					part.subsets.get("apps/cli"),
					files.slice(0, selected),
				);
				assert.equal(slice.count, expected);
				return slice.indexes;
			}).flat();
			assert.deepEqual(
				seen.sort(),
				Array.from({ length: expected }, (_, i) => i),
			);
		}
	});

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
				"pnpm run precheck && vitest run",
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
				"--cache=local:,remote:",
				"--concurrency=1",
				"--",
				"--passWithNoTests",
				"--config=../../scripts/ci/cli-vitest-shard.config.ts",
				"--shard=1/4",
			],
			[
				"exec",
				"turbo",
				"run",
				"test",
				"--filter=./apps/cli",
				"--only",
				"--cache=local:,remote:",
				"--concurrency=1",
				"--",
				"--passWithNoTests",
				"--config=../../scripts/ci/cli-vitest-shard.config.ts",
				"--shard=3/4",
			],
		]);
	});
});

it("partitions the complete commands suite when an input package changes", () => {
	const dir = "packages/internal/core/commands";
	const dependency = "packages/lib/src/client.ts";
	const source = JSON.parse(
		readFileSync(new URL(`../../${dir}/package.json`, import.meta.url), "utf8"),
	);
	assert.equal(source.scripts.test, "vitest run");
	assert.match(source.scripts.pretest, /ensure-built\.mts$/u);
	const fixture = {
		...extend(repo, {
			[`${dir}/package.json`]: JSON.stringify(source),
			[`${dir}/test/compile.test.ts`]: 'import "@t/lib/client";',
			[`${dir}/test/dynamic.test.ts`]:
				'it("loads generated inputs", () => {});',
		}),
		workspaces: [
			...repo.workspaces,
			{ dir, name: "@hobo/commands", dependencies: ["@t/lib"] },
		],
	};
	fc.assert(
		fc.property(fc.integer({ min: 1, max: 16 }), (count) => {
			const plan = planDependentTests([dependency], fixture);
			assert.equal(plan.mode, "scoped");
			if (plan.mode !== "scoped") throw new Error("expected scoped plan");
			assert.ok(plan.full.includes(dir));
			assert.equal(plan.subsets.has(dir), false);
			const assignments = Array.from({ length: count }, (_, index) =>
				shardTestPlan(
					plan,
					fixture.workspaces,
					index,
					count,
					undefined,
					undefined,
					fixture,
				),
			).flatMap((part) =>
				part.mode === "scoped"
					? (part.vitestShards?.get(dir)?.indexes ?? [])
					: [],
			);
			assert.deepEqual(
				assignments.sort((a, b) => a - b),
				[0, 1],
			);
		}),
	);
});

it("keeps generated and computed command tests when only a test dependency changes", () => {
	const dir = "packages/internal/core/commands";
	const registry = "scripts/checks/test-deps-runtime-reaches.json";
	const dependency = "packages/lib/src/client.ts";
	const manifestPath = `${dir}/package.json`;
	const source = {
		name: "@hobo/commands",
		scripts: { test: "vitest run" },
		devDependencies: { "@t/lib": "workspace:*" },
	};
	const fixture: Repo = {
		...extend(repo, {
			[manifestPath]: JSON.stringify(source),
			[`${dir}/test/direct.test.ts`]: 'import "@t/lib/client";',
			[`${dir}/test/computed.test.ts`]: "await import(target);",
			[`${dir}/test/generated.test.ts`]: "installGeneratedApp();",
			[`${dir}/test/second.test.ts`]: 'import "@t/lib/client";',
			[`${dir}/test/unrelated.test.ts`]: "testUsage();",
			[registry]: JSON.stringify({
				reaches: [
					{
						from: `${dir}/test/generated.test.ts`,
						needs: ["@t/lib#build"],
						why: "links lib",
					},
				],
			}),
		}),
		workspaces: [
			...repo.workspaces,
			{ dir, name: "@hobo/commands", dependencies: ["@t/lib"] },
		],
	};
	const plan = planDependentTests([dependency], fixture);
	if (plan.mode !== "scoped") throw new Error("unexpected full plan");
	assert.deepEqual(plan.subsets.get(dir), [
		"test/computed.test.ts",
		"test/direct.test.ts",
		"test/generated.test.ts",
		"test/second.test.ts",
	]);
	assert.equal(vitestShardsForUnit(plan, dir, undefined, fixture), 2);
	const prior = JSON.stringify({
		reaches: [
			{
				from: `${dir}/test/unrelated.test.ts`,
				needs: ["@t/lib#build"],
				why: "previous link",
			},
		],
	});
	assert.ok(
		scoped(
			planDependentTests([dependency, registry], {
				...fixture,
				readBase: (path) => (path === registry ? prior : undefined),
			}),
		).full.includes(dir),
	);
	for (const fallback of [
		extend(fixture, {
			[manifestPath]: JSON.stringify({
				...source,
				dependencies: source.devDependencies,
			}),
		}),
		extend(fixture, { [registry]: "{broken" }),
		extend(fixture, { [registry]: '{"reaches":[]}' }),
		extend(fixture, {
			[registry]:
				'{"reaches":[{"from":"packages/internal/core/commands/test/no-longer-present.test.ts"}]}',
		}),
	])
		assert.ok(
			scoped(planDependentTests([dependency], fallback)).full.includes(dir),
		);
	assert.ok(
		scoped(planDependentTests([dependency, registry], fixture)).full.includes(
			dir,
		),
	);
});

for (const [dir, name] of [
	["packages/internal/cd/core", "@hobo/cd-core"],
	["packages/internal/providers/ci/gh-actions", "@hobo/ci-gh-actions"],
] as const) {
	it(`assigns ${name} file shards once without expanding an affected subset`, () => {
		const manifest = readFileSync(
			new URL(`../../${dir}/package.json`, import.meta.url),
			"utf8",
		);
		const files = Array.from(
			{ length: 8 },
			(_, i) => `${dir}/test/${i}.test.ts`,
		);
		const fixture: Repo = {
			...extend(repo, {
				[`${dir}/package.json`]: manifest,
				...Object.fromEntries(files.map((file) => [file, ""])),
			}),
			workspaces: [...repo.workspaces, { dir, name, dependencies: [] }],
		};
		const full: TestPlan = {
			mode: "scoped",
			full: [dir],
			subsets: new Map(),
			skipped: [],
		};
		assert.equal(vitestShardsForUnit(full, dir, undefined, fixture), 4);
		fc.assert(
			fc.property(
				fc.integer({ min: 1, max: 16 }),
				fc.integer({ min: 1, max: files.length }),
				(count, selected) => {
					const subset = files.slice(0, selected);
					const plan: TestPlan = {
						mode: "scoped",
						full: [],
						subsets: new Map([[dir, subset]]),
						skipped: [],
					};
					const assignments: number[] = [];
					for (let index = 0; index < count; index += 1) {
						const part = shardTestPlan(
							plan,
							fixture.workspaces,
							index,
							count,
							undefined,
							undefined,
							fixture,
						);
						assert.equal(part.mode, "scoped");
						if (part.mode !== "scoped") throw new Error("expected scoped plan");
						assert.deepEqual(part.full, []);
						if (part.subsets.has(dir))
							assert.deepEqual(part.subsets.get(dir), subset);
						assignments.push(...(part.vitestShards?.get(dir)?.indexes ?? []));
					}
					const expected = vitestShardsForUnit(plan, dir, undefined, fixture);
					assert.deepEqual(
						assignments.sort((a, b) => a - b),
						expected === 1 ? [] : Array.from({ length: expected }, (_, i) => i),
					);
				},
			),
		);
	});
}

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
		readBase: (path) => base.readBase?.(path),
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
			"pnpm run precheck && vitest run",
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

	it("preserves readers without treating a test-only typecheck as an exported build input", () => {
		const config = "packages/lib/tsconfig.capability-tests.json";
		const tree = extend(built, {
			"packages/lib/package.json": manifest("@t/lib", "vitest run", {
				scripts: {
					build: "tsc -p tsconfig.build.json",
					pretest: "tsrs --noEmit -p tsconfig.capability-tests.json",
					test: "vitest run",
				},
				exports: {
					".": "./dist/index.js",
					"./client": "./dist/client.js",
					"./feat/a": "./dist/feat/a.js",
				},
			}),
			[config]: "{}",
			"packages/app/test/config.test.ts": `const path = "${config}";`,
		});
		const selected = scoped(planDependentTests([config], tree));
		assert.ok(selected.full.includes("packages/lib"));
		assert.deepEqual(selected.subsets["packages/app"], [
			"test/computed.test.ts",
			"test/config.test.ts",
		]);
	});

	it("keeps unaffected entry points scoped when a manifest adds an explicit export", () => {
		const path = "packages/lib/package.json";
		const previous = manifest("@t/lib", "vitest run", {
			exports: {
				".": "./dist/index.js",
				"./client": "./dist/client.js",
				"./feat/a": "./dist/feat/a.js",
			},
		});
		const newEntry = "packages/lib/src/new-entry.ts";
		const tree = extend(
			{ ...built, readBase: (file) => (file === path ? previous : undefined) },
			{
				[path]: manifest("@t/lib", "vitest run", {
					exports: {
						".": "./dist/index.js",
						"./client": "./dist/client.js",
						"./feat/a": "./dist/feat/a.js",
						"./new-entry": "./dist/new-entry.js",
					},
				}),
				[newEntry]: "export {};",
				"packages/app/test/new-entry.test.ts": 'import "@t/lib/new-entry";',
				"packages/app/test/manifest.test.ts": `const path = "${path}";`,
			},
		);
		assert.deepEqual(
			scoped(planDependentTests([path, newEntry], tree)).subsets[
				"packages/app"
			],
			[
				"test/computed.test.ts",
				"test/manifest.test.ts",
				"test/new-entry.test.ts",
			],
		);
		assert.ok(
			scoped(
				planDependentTests([path], { ...tree, readBase: () => undefined }),
			).subsets["packages/app"]?.includes("test/cli.test.ts"),
		);
	});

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

	it("limits a shared conformance helper to its readers and keeps uncertain dependents", () => {
		const dir = "packages/internal/testing/conformance";
		const helper = `${dir}/test/stack-fixture.ts`;
		const sample = {
			...extend(repo, {
				[`${dir}/package.json`]: manifest("@t/conformance", "vitest run"),
				[`${dir}/tsconfig.json`]:
					'{"compilerOptions":{"rootDir":"src"},"include":["src"]}',
				[helper]: "export {};",
				[`${dir}/test/independent.test.ts`]: "export {};",
				[`${dir}/test/consumer.test.ts`]: 'import "./stack-fixture.js";',
				[`${dir}/src/index.ts`]: "export {};",
				"packages/app/test/fixture.ts":
					'import "../../testing/conformance/test/stack-fixture.js";',
				"packages/app/test/linked.test.ts": 'import "./fixture.js";',
				"packages/app/test/computed.test.ts": "await import(name);",
				"packages/lib/test/list.test.ts":
					'const dir="packages/internal/testing/conformance/test/";',
			}),
			laneGlobs: ["packages/internal/testing/*", "packages/*"],
			workspaces: [
				...repo.workspaces.map((ws) =>
					ws.dir === "packages/app"
						? { ...ws, dependencies: [...ws.dependencies, "@t/conformance"] }
						: ws,
				),
				{ dir, name: "@t/conformance", dependencies: [] },
			],
		};
		const rules = `${dir}/src/boundaries.ts`;
		const ruleReader = "test/rules.test.ts";
		const metadata = [
			"const KNOWN_PACKAGE_PATHS = new Set([",
			`"${dir}",`,
			"]);",
			`const outside = edge.to !== "${dir}" && edge.to !== "packages/core";`,
			"export const canonicalWorkspaceEdges: readonly WorkspaceEdge[] = [",
			`{ from: "${dir}", to: "packages/core/kernel" },`,
			"{",
			'from: "packages/runtime/local",',
			`to: "${dir}",`,
			"},",
			"];",
		].join("\n");
		const rulesPlan = (extra: string, input = helper) =>
			scoped(
				planDependentTests([input], {
					laneGlobs: sample.laneGlobs,
					...extend(sample, {
						[rules]: `${metadata}\n${extra}`,
						[`${dir}/${ruleReader}`]: 'import "../src/boundaries.js";',
					}),
				}),
			);
		assert.deepEqual(rulesPlan("").subsets[dir], ["test/consumer.test.ts"]);
		for (const usage of [
			`readDir("${dir}");`,
			`const path = "${dir}";`,
			`const tests = "${dir}/test/";`,
		])
			assert.ok(rulesPlan(usage).subsets[dir]?.includes(ruleReader));
		assert.ok(
			rulesPlan("", `${dir}/test/independent.test.ts`).subsets[dir]?.includes(
				ruleReader,
			),
		);
		const plan = scoped(planDependentTests([helper], sample));
		assert.deepEqual(plan.subsets[dir], ["test/consumer.test.ts"]);
		for (const file of ["linked", "computed"])
			assert.ok(plan.subsets["packages/app"]?.includes(`test/${file}.test.ts`));
		assert.ok(plan.subsets["packages/lib"]?.includes("test/list.test.ts"));
		for (const paths of [
			[helper, `${dir}/src/index.ts`],
			[`${dir}/test/cloud-redaction.ts`],
		])
			assert.ok(scoped(planDependentTests(paths, sample)).full.includes(dir));
		assert.ok(
			scoped(
				planDependentTests([helper], {
					...sample,
					read: (path) => (path === helper ? undefined : sample.read(path)),
				}),
			).full.includes(dir),
		);
	});

	it("scopes a source-only Vitest workspace without hiding direct or directory readers", () => {
		const dir = "packages/app";
		const file = `${dir}/test/pure.test.ts`;
		const config = `${dir}/tsconfig.json`;
		const tree = extend(repo, {
			[config]: JSON.stringify({
				compilerOptions: { rootDir: "src" },
				include: ["src"],
			}),
			[`${dir}/test/independent.test.ts`]: "export {};",
			[`${dir}/test/linked.test.ts`]: 'import "./pure.test.js";',
			"packages/lib/test/reader.test.ts":
				'import "../../app/test/pure.test.js";',
			"packages/lib/test/scanner.test.ts": 'const dir = "packages/app/test/";',
		});
		const result = scoped(planDependentTests([file], tree));
		assert.ok(!result.full.includes(dir));
		assert.ok(result.subsets[dir]?.includes("test/pure.test.ts"));
		assert.ok(result.subsets[dir]?.includes("test/linked.test.ts"));
		assert.ok(!result.subsets[dir]?.includes("test/independent.test.ts"));
		for (const reader of ["reader", "scanner"])
			assert.ok(
				result.full.includes("packages/lib") ||
					result.subsets["packages/lib"]?.includes(`test/${reader}.test.ts`),
			);
		for (const update of [
			{ [config]: '{"include":["src","test"]}' },
			{ [`${dir}/package.json`]: manifest("@t/app", "vitest run test/") },
			{
				[`${dir}/package.json`]: manifest("@t/app", "vitest run", {
					scripts: { test: "vitest run", pretest: "pnpm run build" },
				}),
			},
			{
				[`${dir}/package.json`]: manifest("@t/app", "vitest run", {
					exports: { "./spec": "./test/pure.test.ts" },
				}),
			},
		])
			assert.ok(
				scoped(planDependentTests([file], extend(tree, update))).full.includes(
					dir,
				),
			);
		assert.ok(
			scoped(
				planDependentTests([file, `${dir}/src/cli.ts`], tree),
			).full.includes(dir),
		);
		assert.ok(
			scoped(
				planDependentTests([`${dir}/test/deleted.test.ts`], tree),
			).full.includes(dir),
		);
	});

	it("runs a changed package whole when its test or documentation changes", () => {
		for (const changed of [
			"packages/app/test/pure.test.ts",
			"packages/conf/README.md",
		])
			assert.deepEqual(scoped(planDependentTests([changed], repo)).full, [
				changed.split("/").slice(0, 2).join("/"),
			]);
	});

	it("checks the readers of formal drivers", () => {
		for (const relative of [
			"model/check-limit.mts",
			"model/Limit.tla",
			"model/Limit.cfg",
		]) {
			const file = `packages/lib/${relative}`;
			const tree = extend(repo, {
				[file]: "",
				"packages/lib/test/reads.test.ts": `new URL("../${relative}", import.meta.url)`,
				"packages/app/test/reads.test.ts": `new URL("../../lib/${relative}", import.meta.url)`,
			});
			const plan = scoped(planDependentTests([file], tree));
			assert.deepEqual(plan.subsets["packages/lib"], ["test/reads.test.ts"]);
			assert.deepEqual(plan.subsets["packages/app"], ["test/reads.test.ts"]);
			assert.ok(
				scoped(
					planDependentTests([file, "packages/lib/src/worker.ts"], tree),
				).full.includes("packages/lib"),
			);
		}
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
				? JSON.stringify({ devDependencies: { esbuild: side } })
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
					"--cache=local:,remote:",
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
			[
				[
					"exec",
					"turbo",
					"run",
					"test",
					"--filter=!./tools/ci-guard",
					"--filter=!./tools/agent-skills",
					"--concurrency=100%",
				],
			],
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
							directory: "packages/internal/core/kernel",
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
			[
				[
					"exec",
					"turbo",
					"run",
					"test",
					"--filter=!./tools/ci-guard",
					"--filter=!./tools/agent-skills",
					"--concurrency=1",
				],
			],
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
	it("uses the build override independently of the test budget before reading the graph", () => {
		const result = spawnSync(
			process.execPath,
			[
				"--no-warnings",
				"scripts/ci/dependent-tests.mts",
				"--build-concurrency",
			],
			{
				encoding: "utf8",
				env: {
					...process.env,
					HOBO_TURBO_CONCURRENCY: "1",
					HOBO_TURBO_BUILD_CONCURRENCY: "3",
				},
			},
		);
		assert.equal(result.status, 0, result.stderr);
		assert.equal(result.stdout.trim(), "3");
	});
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
	const repoTree = (): Repo => {
		tree ??= readRepo();
		return tree;
	};
	const plan = (path: string) => scoped(planDependentTests([path], repoTree()));

	it("keeps the standalone build and compiler suites out of shell-only changes", () => {
		const selected = plan("packages/internal/core/cli-shell/src/render.ts");
		assert.ok(selected.full.includes("packages/internal/core/cli-shell"));
		assert.ok(
			selected.full.includes("packages/internal/core/commands") ||
				selected.subsets["packages/internal/core/commands"]?.includes(
					"test/shell.test.ts",
				),
		);
		for (const owner of [
			"packages/internal/core/app-build",
			"packages/internal/core/codegen",
			"packages/internal/core/app-scaffold",
			"packages/internal/core/app-loader",
			"packages/internal/core/deployment-client",
		]) {
			assert.ok(!selected.full.includes(owner));
			assert.equal(selected.subsets[owner], undefined);
		}
	});

	it("keeps generated runtime fixtures without running unrelated CLI tests", () => {
		const dir = "packages/internal/core/commands";
		const selected = plan(
			"packages/internal/runtime/core/src/notification-wit-host.ts",
		);
		const files = selected.subsets["packages/internal/core/codegen"];
		assert.ok(files?.includes("test/codegen-app-compilation.test.ts"));
		assert.ok(files?.includes("test/generated-runtime-execution.test.ts"));
		assert.ok(!selected.full.includes(dir));
		assert.ok(!selected.full.includes("packages/internal/core/app-build"));
		assert.ok(
			!selected.subsets["packages/internal/core/app-build"]?.includes(
				"test/build-real-componentize.test.ts",
			),
		);
		assert.ok(!selected.subsets[dir]?.includes("test/shell.test.ts"));
		assert.ok(
			plan("packages/internal/core/kernel/src/index.ts").full.includes(dir),
		);
	});

	it("traces live Rivet fixtures separately from provider registration and unrelated hosts", () => {
		const { reaches } = createWalker(repoTree());
		const root = "tools/rivet-composition/test/";
		const provider = "packages/internal/providers/iac/alchemy-rivet/src/";
		const core = "packages/internal/runtime/core/src/";
		const matrix = `${root}rivet-composed-live.test.ts`;
		const storage = `${root}rivet-composed-storage-component.test.ts`;
		for (const entry of [matrix, storage]) {
			for (const leaf of [
				`${provider}rivet-bindle-messaging.ts`,
				`${provider}rivet-kv-client.ts`,
				`${provider}rivet-topic-application.ts`,
				`${core}bindle-async-component.ts`,
			]) {
				assert.equal(reaches(entry, new Set([leaf]), true), leaf);
			}
			for (const leaf of [
				`${core}notification-wit-host.ts`,
				`${provider}rivet-http-job.ts`,
			]) {
				assert.equal(reaches(entry, new Set([leaf]), true), undefined);
			}
		}
		for (const [entry, other, fixture] of [
			[matrix, storage, "matrix-main.mjs"],
			[storage, matrix, "storage-main.mjs"],
		] as const) {
			const leaf = `${root}fixtures/${fixture}`;
			assert.equal(reaches(entry, new Set([leaf]), true), leaf);
			assert.equal(reaches(other, new Set([leaf]), true), undefined);
		}
		const component = `${core}bindle-storage-component.ts`;
		assert.equal(reaches(storage, new Set([component]), true), component);
		assert.equal(reaches(matrix, new Set([component]), true), undefined);
		for (const name of [
			"rivet-bucket-record",
			"rivet-kv-record",
			"rivet-bindle-kv",
			"rivet-bindle-bucket",
			"rivet-bindle-messaging",
		]) {
			assert.equal(
				reaches(
					`${provider + name}.ts`,
					new Set([
						`${provider}rivet-standalone.ts`,
						`${provider}rivet-multi.ts`,
					]),
					true,
				),
				undefined,
				name,
			);
		}
	});

	it("keeps Alchemy execution checks off CD placement while retaining provider plans", () => {
		const engine = plan(
			"packages/internal/providers/iac/alchemy/src/runtime-effect-fence.ts",
		);
		assert.ok(engine.full.includes("packages/internal/providers/iac/alchemy"));
		assert.ok(!engine.full.includes("apps/cli"));
		assert.ok(
			!engine.subsets["apps/cli"]?.includes("test/cd-placement.test.ts"),
		);
		assert.ok(!engine.full.includes("apps/cd"));
		assert.equal(engine.subsets["apps/cd"], undefined);
		for (const [dir, file] of [
			["cloud/aws-yard", "aws-http-plan"],
			["cloud/cloudflare-yard", "cloudflare-container-plan"],
			["iac/alchemy-rivet", "rivet-namespace"],
		] as const) {
			const path = `packages/internal/providers/${dir}`;
			assert.ok(engine.subsets[path]?.includes(`test/${file}.test.ts`), path);
		}
	});

	it("propagates existing connection edits through CD and the CLI", () => {
		const owner = "packages/internal/providers/iac/alchemy-contracts";
		const change = plan(`${owner}/src/existing-connection.ts`);
		assert.ok(change.full.includes(owner));
		assert.ok(
			change.subsets["apps/cd"]?.includes("test/vercel-connection.test.ts"),
		);
		assert.ok(
			change.subsets["apps/cli"]?.includes("test/cd-placement.test.ts"),
		);
		assert.ok(
			change.subsets["packages/internal/providers/iac/alchemy"]?.includes(
				"test/existing-connection.test.ts",
			),
		);
	});

	const tiered = [
		"packages/internal/identity/auth-md",
		"packages/internal/core/claims",
		"packages/internal/testing/conformance",
		"packages/internal/providers/packs/framework",
		"packages/internal/core/redaction",
		"packages/internal/providers/cloud/aws",
		"packages/internal/providers/cloud/browser-wasm",
		"packages/internal/providers/cloud/kubernetes",
		"packages/internal/providers/data/neon",
		"packages/internal/providers/cloud/netlify",
		"packages/internal/providers/data/prisma-postgres",
		"packages/internal/providers/cloud/ttl-sh",
		"packages/internal/providers/data/upstash",
		"packages/internal/providers/cloud/vercel",
		"packages/internal/manifest/recipes",
		"tools/redaction-test-harness",
	];
	const withTiered = (...others: string[]) => [...tiered, ...others].sort();

	const merging = [
		"tools/fuzz",
		"tools/control-plane-integration",
		"tools/provider-conformance",
		"tools/provider-planning",
		"tools/service-emulators",
		"packages/internal/core/commands",
		"packages/internal/core/codegen",
		"packages/internal/core/app-loader",
		"packages/internal/core/app-scaffold",
		"packages/internal/core/cli-shell",
		"packages/internal/core/deployment-client",
		"packages/internal/core/app-build",
		"apps/cli",
		"packages/internal/providers/cloud/aws-yard",
		"packages/internal/providers/cloud/cloudflare-yard",
		"packages/internal/providers/iac/alchemy",
		"packages/internal/providers/iac/alchemy-rivet",
		"packages/internal/providers/runners/agent37",
		"packages/internal/identity/secret-store-claim",
		"packages/internal/providers/secrets/claim-adapters",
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

	for (const [owner, file] of [
		["packages/internal/core/cli-shell", "test/shell-render.test.ts"],
		["packages/internal/core/app-loader", "test/http.test.ts"],
		["packages/internal/core/app-scaffold", "test/new.test.ts"],

		["packages/internal/core/commands", "test/shell.test.ts"],
		["packages/internal/core/codegen", "test/codegen-tree-safety.test.ts"],
		[
			"packages/internal/core/app-build",
			"test/build-real-componentize.test.ts",
		],
		["tools/control-plane-integration", "test/desired-state.test.ts"],
		["tools/provider-conformance", "test/chaos-resolver.test.ts"],
		["tools/provider-planning", "test/sdk-kv-planning.test.ts"],
		[
			"packages/internal/core/deployment-client",
			"test/hosting-custody.oracle.test.ts",
		],
		[
			"packages/internal/core/deployment-client",
			"test/session.contract.test.ts",
		],
	] as const)
		it(`limits a private test edit to ${owner}/${file}`, () => {
			const result = plan(`${owner}/${file}`);
			assert.deepEqual(result.full, []);
			assert.deepEqual(result.subsets, { [owner]: [file] });
		});

	it("keeps the service emulator integration in its own test workspace", () => {
		const dir = "tools/service-emulators";
		assert.deepEqual(plan(`${dir}/test/service-emulators.test.ts`).full, [dir]);
	});

	it("keeps provider boundary checks for a Vercel unit test without selecting CLI consumers", () => {
		const dir = "packages/internal/providers/cloud/vercel";
		const result = plan(`${dir}/test/vercel-promote.test.ts`);
		assert.deepEqual(result.full, []);
		assert.deepEqual(result.subsets, {
			[dir]: ["test/vercel-promote.test.ts"],
			"packages/internal/testing/conformance": [
				"test/boundaries-tier-parity.test.ts",
				"test/boundaries.test.ts",
			],
		});
	});

	it("keeps the manifest tests that read relocated control-plane tests", () => {
		const result = plan(
			"tools/control-plane-integration/test/placement.test.ts",
		);
		assert.ok(
			result.subsets["tools/manifest-round-trip"]?.includes(
				"test/round-trip.test.ts",
			),
		);
		assert.ok(
			result.subsets["packages/internal/manifest/declaration"]?.includes(
				"test/provenance.test.ts",
			),
		);
	});

	it("runs a test that imports another package's source by relative path", () => {
		assert.ok(
			plan("packages/internal/economics/broker/src/budget-signals.ts").subsets[
				"packages/internal/ci/core"
			]?.includes("test/ci-routing.test.ts"),
		);
	});

	for (const dir of [
		"packages/internal/core/kernel",
		"packages/internal/core/commands",
		"packages/internal/core/codegen",
		"packages/internal/core/app-build",
		"packages/internal/core/policy",
	])
		it(`runs the dependents of ${dir} when its manifest or tsconfig changes`, () => {
			const repo = repoTree();
			const manifestOf = JSON.parse(repo.read(`${dir}/package.json`) ?? "{}");
			const entry = exportTarget(manifestOf, ".") ?? "";
			const source = `${dir}/${entry.replace(/^\.\/dist\//u, "src/").replace(/\.js$/u, ".ts")}`;
			assert.ok(repo.files.has(source), source);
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
		const leaf =
			"packages/internal/core/kernel/src/_generated/actor_host_port_pb.ts";
		const repo = repoTree();
		assert.ok(
			repo.files.has(leaf),
			`${leaf} is gone: use another generated file of @hobo/core that none of its modules imports`,
		);
		const { reaches } = createWalker(repo);
		const through = [...repo.files]
			.filter(
				(file) =>
					file.startsWith("packages/internal/core/kernel/src/") &&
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
		assert.ok(full.includes("packages/internal/core/kernel"));
		for (const dir of [
			"packages/internal/economics/broker",
			"packages/internal/core/contracts",
			"packages/internal/data/events",
		])
			assert.ok(
				skipped.includes(dir),
				`${dir} is not skipped for a change to ${leaf}. If one of its tests now reaches that file, or the walk gives up on one (a computed import(), a literal naming a directory that holds packages), name another dependent that only imports @hobo/core; otherwise importing @hobo/core selects every dependent again.`,
			);
	});
});

it("uses CLI file durations when a small selection carries most of the cost", () => {
	const dir = "apps/cli";
	const selected = [
		"test/starter-deployment-end-to-end.test.ts",
		"test/persistent-local-deployment.test.ts",
		"test/ci-secret-store-connect.test.ts",
		"test/wasm-host-parity.test.ts",
	];
	const other = Array.from({ length: 100 }, (_, i) => `test/${i}.test.ts`);
	const repo = {
		workspaces: [],
		read: () => undefined,
		files: new Set([...selected, ...other].map((s) => `${dir}/${s}`)),
	};
	const weight = (files: string[]) =>
		planUnitLoadSeconds(
			{
				mode: "scoped",
				subsets: new Map([[dir, files]]),
				skipped: [],
				full: [],
			},
			dir,
			repo,
		);
	assert.ok(weight(selected) > 3 * 45);
	assert.ok(weight(other.slice(0, 50)) >= 80);
	assert.ok(weight(other.slice(0, 4)) < 45);
});
