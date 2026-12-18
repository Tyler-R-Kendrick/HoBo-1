import assert from "node:assert/strict";
import { rootBuildPlan } from "../../../../scripts/ci/root-build.mts";
import { parseBuildScript } from "../../../../scripts/dev/build-workspace.mts";
import { selectRelevantChecks } from "../../../../scripts/dev/relevant-check-policy.ts";

const bit = [false, true];
for (const cold of bit)
	for (const promotion of bit)
		for (const pluginBuildCompleted of bit) {
			process.env.HOBO_CI_BATCH_BUILD = cold ? "1" : "0";
			const { checks } = selectRelevantChecks({
				base: "origin/main",
				files: ["scripts/ci/workflow.mts"],
				promotion,
				pluginBuildCompleted,
				workspaceTestsCoveredExternally: true,
			});
			const batch = checks.filter((c) =>
				c.args.includes("scripts/ci/root-build.mts"),
			);
			const full = checks.filter(
				(c) => c.command === "pnpm" && c.args.includes("typecheck:root"),
			);
			assert.equal(batch.length + full.length, 1);
			assert.equal(
				batch.length === 1,
				cold && promotion && pluginBuildCompleted,
			);
		}

const leaf = {
	taskId: "lib#build",
	package: "lib",
	task: "build",
	directory: "external/lib",
	command: "tsc -p tsconfig.json",
	dependencies: [],
	outputs: ["dist/**"],
	cache: { status: "MISS" },
};
const app = {
	...leaf,
	taskId: "app#build",
	package: "app",
	directory: "apps/app",
	command: "tsrs -p tsconfig.json",
	dependencies: [leaf.taskId],
};
const root = {
	...app,
	taskId: "//#typecheck:root",
	package: "//",
	task: "typecheck:root",
	directory: "",
	dependencies: [app.taskId],
	outputs: null,
};
const workspace = [leaf, app].map((task) => ({
	name: task.package,
	dir: task.directory,
	dependencies: task.dependencies.map((id) => id.split("#")[0] ?? ""),
	steps: parseBuildScript(task.command),
}));
const tasks = [leaf, app, root];
const plan = rootBuildPlan(
	JSON.stringify({ tasks }),
	workspace,
	"typecheck:root",
);
assert.deepEqual(plan?.external, [leaf.package]);
assert.deepEqual(
	plan?.internal.map((pkg) => pkg.name),
	[app.package],
);
const warmLeaf = { ...leaf, cache: { status: "HIT" } };
assert.deepEqual(
	rootBuildPlan(JSON.stringify({ tasks: [warmLeaf, app] }), workspace, "build"),
	plan,
);
assert.deepEqual(
	rootBuildPlan(
		JSON.stringify({ tasks: [warmLeaf, app, root] }),
		workspace,
		"typecheck:root",
	),
	plan,
);
assert.equal(
	rootBuildPlan(JSON.stringify({ tasks }), workspace, "build"),
	undefined,
);
for (const task of tasks) {
	for (const replacement of [
		[],
		[task, task],
		...(task === leaf ? [] : [[{ ...task, cache: { status: "HIT" } }]]),
		[{ ...task, dependencies: ["missing#build"] }],
		[{ ...task, task: "lint" }],
		[{ ...task, outputs: ["other/**"] }],
	]) {
		const mutated = tasks.flatMap((t) => (t === task ? replacement : [t]));
		assert.equal(
			rootBuildPlan(
				JSON.stringify({ tasks: mutated }),
				workspace,
				"typecheck:root",
			),
			undefined,
		);
	}
}
for (const invalid of [
	[{ ...leaf, dependencies: [app.taskId] }, app, root],
	[leaf, { ...app, directory: "apps/different" }, root],
	[leaf, { ...app, command: "tsc -p tsconfig.json" }, root],
	[leaf, { ...app, command: app.command + " && verify" }, root],
	[leaf, { ...app, dependencies: [root.taskId] }, root],
	[leaf, app, root, { ...app, taskId: "extra#test" }],
])
	assert.equal(
		rootBuildPlan(
			JSON.stringify({ tasks: invalid }),
			workspace,
			"typecheck:root",
		),
		undefined,
	);
