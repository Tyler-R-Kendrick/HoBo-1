import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { it } from "node:test";
import {
	runWorkspaceQueue,
	sharedWorkspaceCommands,
	type TestGraph,
	type TestPlan,
} from "../ci/dependent-tests.mts";

const writer = "test/mcp-cold-start.test.ts";
const ceremony = "test/evals/owner-ceremony-smoke.eval.test.ts";
const reader = "test/broker-runtime.test.ts";

it("fences only the CLI slice that rebuilds the source workspace", () => {
	const cli = "apps/cli";
	const graph: TestGraph = () => [
		{
			taskId: "@hobo/cli#test",
			task: "test",
			directory: cli,
			command: "vitest run",
			dependencies: [],
		},
	];
	const selected = (files?: string[], indexes?: number[]): TestPlan => ({
		mode: "scoped",
		full: files || indexes ? [] : [cli],
		subsets: files ? new Map([[cli, files]]) : new Map(),
		vitestShards: indexes ? new Map([[cli, { count: 6, indexes }]]) : undefined,
		skipped: [],
	});
	const files = [writer, reader];
	const shared = sharedWorkspaceCommands(
		[
			selected(files, [0, 3, 4]),
			selected(undefined, [0, 1]),
			selected(files),
			selected(),
			selected([reader], [0, 1]),
			selected([ceremony, reader], [0, 1]),
			selected([ceremony]),
		],
		graph,
		"1",
	);
	assert.ok(shared);
	assert.deepEqual(
		shared.tests.map((group) => group.map((command) => command.exclusive)),
		[
			[true, false, false],
			[true, false],
			[true],
			[true],
			[false, false],
			[true, false],
			[true],
		],
	);
	for (const command of shared.tests.flat()) {
		assert.ok(command.args.includes("--only"));
		assert.ok(command.args.includes("--cache=local:,remote:"));
		assert.equal(
			command.args.includes("--no-file-parallelism"),
			command.exclusive,
		);
	}
	assert.deepEqual(
		shared.tests.flat().flatMap((item) => item.wholeSuite ?? []),
		["@hobo/cli"],
	);
});

it("drains parallel readers before each exclusive build and keeps failures", async () => {
	const work = [true, false, false, true, false].map((exclusive, index) => ({
		exclusive,
		index,
	}));
	for (const failing of [undefined, 1, 3]) {
		let active = 0,
			peak = 0;
		const completed: number[] = [];
		const status = await runWorkspaceQueue(
			work,
			2,
			async ({ exclusive, index }) => {
				if (exclusive) {
					assert.equal(active, 0);
					assert.ok([1, 2, 4].every((reader) => completed.includes(reader)));
				}
				active++;
				peak = Math.max(peak, active);
				await new Promise<void>((done) => setImmediate(done));
				active--;
				completed.push(index);
				return failing === index ? 1 : 0;
			},
		);
		assert.equal(peak, 2);
		assert.deepEqual(completed.sort(), [0, 1, 2, 3, 4]);
		assert.equal(status, failing === undefined ? 0 : 1);
	}
});

it("isolates both source launchers in CLI shard one without losing readers", () => {
	const files = [
		"test/persistent-local-deployment.test.ts",
		reader,
		"test/starter-deployment-end-to-end.test.ts",
		writer,
		ceremony,
	];
	const slices = [1, 2, 3].map((index) => {
		const result = spawnSync(
			"pnpm",
			[
				"--dir",
				"apps/cli",
				"exec",
				"vitest",
				"list",
				"--filesOnly",
				"--config=../../scripts/ci/cli-vitest-shard.config.ts",
				`--shard=${index}/3`,
				...files,
			],
			{ encoding: "utf8", timeout: 30000 },
		);
		assert.equal(result.status, 0, result.stderr);
		return files.filter((file) => result.stdout.includes(file));
	});
	assert.deepEqual(slices[0], [writer, ceremony]);
	assert.ok(slices.every((slice) => slice.length > 0));
	assert.deepEqual(slices.flat().sort(), files.sort());
});
