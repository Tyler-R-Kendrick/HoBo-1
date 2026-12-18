import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { readRepo } from "../ci/dependent-tests.mts";
import { checkpointName } from "../ci/lane-checkpoints.mts";
import {
	affectedInstallSeeds,
	groupShardPlans,
	needsWorkspaceLockfile,
	providerInstallDirs,
	verificationInstallDirs,
	workspaceInstallDirs,
} from "../ci/verification-install-scope.mts";
import {
	checkpointScope,
	pluginOnly,
	verificationContext,
} from "../ci/workflow.mts";
import { readWorkspace } from "../dev/build-workspace.mts";

test("scopes installation to the selected site test, its codegen tools and dependencies", () => {
	const root = mkdtempSync(join(tmpdir(), "hobo-ci-install-"));
	const write = (path: string, text: string) => {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), text);
	};
	const git = (...args: string[]) =>
		execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
	try {
		git("init", "-q");
		git("config", "user.name", "Test Fixture");
		git("config", "user.email", "ci@example.test");
		write("package.json", '{"name":"root","private":true}\n');
		write(
			"pnpm-workspace.yaml",
			"packages:\n  - apps/*\n  - tools/*\n  - packages/internal/core/*\n  - packages/internal/providers/runtime/*\n",
		);
		write(
			"turbo.json",
			'{"tasks":{"test":{"dependsOn":["build"]},"@hobo/iac-alchemy-rivet#test":{"dependsOn":["@hobo/core-fixture#build"]}}}\n',
		);
		for (const id of [
			"workspace-tests",
			"pr-gate-validation",
			"unknown-work",
			"pricing-gate",
		]) {
			write(
				`scripts/ci/lanes/${id}.json`,
				JSON.stringify({
					id,
					name: id,
					from: "test",
					events: ["merge_group"],
					timeout_minutes: 1,
				}),
			);
		}
		write(
			"apps/site/package.json",
			JSON.stringify({
				name: "@hobo/site",
				scripts: { test: "pnpm run codegen:check && vitest run" },
				dependencies: { "@hobo/core-fixture": "workspace:*" },
			}),
		);
		write(
			"packages/internal/core/library/package.json",
			'{"name":"@hobo/core-fixture"}\n',
		);
		write("tools/schema-tools/package.json", '{"name":"@hobo/schema-tools"}\n');
		write(
			"tools/control-plane-integration/package.json",
			'{"name":"@hobo/control-plane-integration"}\n',
		);
		write("tools/rivet/package.json", '{"name":"@hobo/iac-alchemy-rivet"}\n');
		write("tools/unrelated/package.json", '{"name":"@hobo/unrelated"}\n');
		write("tools/agent-skills/package.json", '{"name":"@hobo/agent-skills"}\n');
		write("apps/cli/package.json", '{"name":"@hobo/cli"}\n');
		write(
			"packages/internal/providers/runtime/rivet/package.json",
			'{"name":"@hobo/runtime-rivet"}\n',
		);
		write("apps/site/src/example.ts", "export const example = 1;\n");
		git("add", ".");
		git("commit", "-qm", "base");
		const base = git("rev-parse", "HEAD");
		write("apps/site/src/example.ts", "export const example = 2;\n");
		git("add", ".");
		git("commit", "-qm", "change site");
		const siteHead = git("rev-parse", "HEAD");
		write(
			"packages/internal/providers/runtime/rivet/test/example.test.ts",
			"export {};\n",
		);
		git("add", ".");
		write("docs/guides/provider.md", "Provider guide");
		git("add", "docs");
		git("commit", "-qm", "add provider test");
		git("update-ref", "refs/remotes/origin/main", base);
		const commit = git("rev-parse", "HEAD");
		const env = {
			...process.env,
			RUNNER_ENVIRONMENT: "github-hosted",
			ImageOS: "ubuntu24",
			ImageVersion: "fixture",
			HOBO_TURBO_USE_AFFECTED: "",
		};
		const planned = ["workspace-tests:0/1"];
		const receipt = checkpointName({
			base,
			commit,
			planned,
			env,
			results: planned.map((id) => ({ id, status: "passed" })),
			git: (args) => git(...args),
		});
		assert.ok(receipt);
		const gatePlan = ["pr-gate-validation", ...planned];
		const gateReceipt = checkpointName({
			base,
			commit,
			planned: gatePlan,
			env,
			results: gatePlan.map((id) => ({ id, status: "passed" })),
			git: (args) => git(...args),
		});
		assert.match(gateReceipt, /^pr-fabric-lanes-v3-/u);
		const verify = (name: string, more: NodeJS.ProcessEnv = {}) =>
			execFileSync(
				process.execPath,
				[
					new URL("../ci/lane-checkpoints.mts", import.meta.url).pathname,
					"impact",
					gatePlan.join(","),
				],
				{
					cwd: root,
					encoding: "utf8",
					env: {
						...env,
						PROVEN_PR_TREE: git("rev-parse", "HEAD^{tree}"),
						PROVEN_PR_BASE: commit,
						CI_BASE: base,
						PROVEN_LANE_CHECKPOINT: name,
						...more,
					},
				},
			).trim();
		assert.equal(verify(gateReceipt), "true");
		assert.equal(verify(receipt), "false");
		assert.equal(verify(gateReceipt, { ImageVersion: "other" }), "false");
		assert.equal(verify(gateReceipt, { CI_BASE: siteHead }), "false");
		assert.equal(
			verify(gateReceipt, { PROVEN_PR_TREE: "0".repeat(40) }),
			"false",
		);
		assert.equal(
			verify(gateReceipt, { HOBO_TURBO_USE_AFFECTED: "1" }),
			"false",
		);
		const gateId = "pr-gate-validation";
		for (const results of [
			[{ id: gateId, status: "failed" }],
			[
				{ id: gateId, status: "passed" },
				{ id: gateId, status: "passed" },
			],
		]) {
			assert.equal(
				checkpointName({
					base,
					commit,
					env,
					planned: [gateId],
					results,
					git: (args) => git(...args),
				}),
				"",
			);
		}
		const prepare = (name: string, ids: string[]) => {
			const output = join(root, "output");
			writeFileSync(output, "");
			write(
				"hobo-verification-plan.json",
				JSON.stringify({
					key: JSON.stringify(["merge_group", base, commit]),
					plan: { planned: ids },
				}),
			);
			execFileSync(
				process.execPath,
				[
					new URL("../ci/workflow.mts", import.meta.url).pathname,
					"prepare-merge-group",
				],
				{
					cwd: root,
					env: {
						...env,
						EVENT_NAME: "merge_group",
						MERGE_GROUP_BASE_SHA: base,
						RUNNER_TEMP: root,
						GITHUB_OUTPUT: output,
						PROVEN_PR_TREE: git("rev-parse", "HEAD^{tree}"),
						PROVEN_PR_BASE: commit,
						PROVEN_LANE_CHECKPOINT: name,
					},
				},
			);
			return readFileSync(output, "utf8");
		};
		const broad = [
			"pr-gate-validation",
			...Array.from({ length: 8 }, (_, i) => `workspace-tests:${i}/8`),
			"release-integration:0/1",
		];
		assert.equal(prepare(receipt, broad), "redistribute=true\n");
		assert.equal(
			prepare(gateReceipt, gatePlan),
			"verified-impact=true\nplugin-only=true\n",
		);
		const module = new URL(
			"../ci/verification-install-scope.mts",
			import.meta.url,
		);
		const output = execFileSync(
			process.execPath,
			[
				"--no-warnings",
				"--input-type=module",
				"-e",
				`import { verificationInstallDirs } from ${JSON.stringify(module.href)};
				const base = ${JSON.stringify(base)};
				const siteGate = verificationInstallDirs({ planned: ["pr-gate-validation"] }, base, "pull_request");
				const original = [
					verificationInstallDirs({ planned: ["workspace-tests:0/1"] }, base, "merge_group"),
					verificationInstallDirs({ planned: ["unknown-work"] }, base, "merge_group"),
					verificationInstallDirs({ planned: ["pr-gate-validation"] }, ${JSON.stringify(siteHead)}, "merge_group"),
				];
				Object.assign(process.env, {PROVEN_PR_TREE: ${JSON.stringify(git("rev-parse", "HEAD^{tree}"))}, PROVEN_PR_BASE: ${JSON.stringify(commit)}, PROVEN_LANE_CHECKPOINT: ${JSON.stringify(receipt)}});
				const scope = () => verificationInstallDirs({ planned: ["workspace-tests:0/1"] }, base, "merge_group");
				const verified = scope();
				process.env.ImageVersion = "new-image";
				const pricing = (...planned) => verificationInstallDirs({ planned }, base, "pull_request");
				console.log(JSON.stringify([...original, verified, scope(), siteGate, pricing("pricing-gate:1/2"), pricing("pricing-gate:1/2", "pricing-gate:0/2")]));`,
			],
			{ cwd: root, encoding: "utf8", env },
		);
		const [scoped, unknown, gate, verified, stale, siteGate, rivet, both] =
			JSON.parse(output);
		const library = readWorkspace(root).find(
			({ name }) => name === "@hobo/core-fixture",
		);
		assert.ok(library);
		assert.deepEqual(
			new Set(rivet),
			new Set([".", "./tools/rivet", `./${library.dir}`]),
		);
		assert.equal(both, null);
		assert.deepEqual(verified, ["."]);
		assert.deepEqual(stale, scoped);
		assert.deepEqual(
			new Set(scoped),
			new Set([
				".",
				"./apps/site",
				"./packages/internal/core/library",
				"./tools/schema-tools",
			]),
		);
		assert.equal(unknown, null);
		assert.deepEqual(
			new Set(siteGate),
			new Set([...scoped, "./apps/cli", "./tools/agent-skills"]),
		);
		assert.deepEqual(
			new Set(gate),
			new Set([".", "./apps/cli", "./tools/agent-skills"]),
		);
		const gateScope = (from: string) =>
			JSON.parse(
				execFileSync(
					process.execPath,
					[
						"--input-type=module",
						"-e",
						`import { verificationInstallDirs } from ${JSON.stringify(module.href)};
						const dirs = verificationInstallDirs({ planned: ["pr-gate-validation"] }, ${JSON.stringify(from)}, "merge_group");
						console.log(JSON.stringify(dirs ?? null));`,
					],
					{ cwd: root, encoding: "utf8", env },
				),
			);
		write("apps/cli/src/example.ts", "export const example = 1;\n");
		git("add", "apps/cli/src/example.ts");
		git("commit", "-qm", "change cli");
		assert.deepEqual(gateScope(commit), gate);
		write("test/dom/example.test.ts", "export {};\n");
		assert.equal(gateScope(base), null);
		for (const [path, expected] of [
			["tools/control-plane-integration/test/registry.test.ts", "true"],
			["tools/control-plane-integration/src/registry.ts", "false"],
		] as const) {
			write(path, "export {};\n");
			git("add", path);
			git("commit", "-qm", path);
			const head = git("rev-parse", "HEAD");
			const current = checkpointName({
				base,
				commit: head,
				env,
				planned: gatePlan,
				results: gatePlan.map((id) => ({ id, status: "passed" })),
				git: (args) => git(...args),
			});
			assert.equal(verify(current, { PROVEN_PR_BASE: head }), expected, path);
			assert.equal(verify(gateReceipt), "false");
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("uses plugin dependencies only when no other lane needs a workspace install", () => {
	assert.equal(pluginOnly("secret-scan,pr-gate-validation,actions-lock"), true);
	for (const lanes of [
		"",
		"secret-scan",
		"pr-gate-validation,workspace-tests:1/2",
		"pr-gate-validation,artifact-trust",
		"pr-gate-validation,release-integration",
		"pr-gate-validation,unknown",
	])
		assert.equal(pluginOnly(lanes), false, lanes);
});

test("includes both prepare link markers and Rivet's explicit test builds in a scoped install", () => {
	const dirs = verificationInstallDirs(
		{ planned: ["pricing-gate:1/2"] },
		"HEAD",
		"pull_request",
	);
	assert.ok(dirs);
	const selected = new Set(
		readWorkspace(process.cwd())
			.filter(({ dir }) => dirs.includes(`./${dir}`))
			.map(({ name }) => name),
	);
	for (const name of [
		"ts-autocode-training",
		"ts-autocode-grounding",
		"@hobo/runtime-core",
		"@hobo/iac-alchemy-rivet",
		"@hobo/economics-pricing",
	])
		assert.ok(selected.has(name), name);
	assert.ok(!selected.has("@hobo/site"));
});

test("installs only the live data engines and their dependencies for the data-live group", () => {
	const dirs = verificationInstallDirs(
		{ planned: ["data-live"] },
		"HEAD",
		"pull_request",
	);
	assert.ok(dirs);
	const selected = new Set(
		readWorkspace(process.cwd())
			.filter(({ dir }) => dirs.includes(`./${dir}`))
			.map(({ name }) => name),
	);
	for (const name of [
		"@hobo/data-core",
		"@hobo/data-sqlite",
		"@hobo/data-node-sqlite",
		"@hobo/data-postgres",
		"@hobo/data-mongodb",
		"@hobo/trails",
		"@hobo/economics-broker",
	])
		assert.ok(selected.has(name), name);
	for (const name of ["@hobo/site", "@hobo/cli"])
		assert.ok(!selected.has(name), name);
});

test("plans a validation group's install from its own workspace shards", () => {
	const repo = readRepo("HEAD");
	const full = repo.workspaces
		.map(({ dir }) => dir)
		.filter((dir) => dir.startsWith("packages/internal/data/"));
	assert.ok(full.length >= 6);
	const plan = {
		mode: "scoped",
		full,
		subsets: new Map<string, readonly string[]>(),
		skipped: [],
	} as const;
	const all = Array.from({ length: 6 }, (_, i) => `workspace-tests:${i}/6`);
	assert.deepEqual(groupShardPlans(plan, all, repo.workspaces, repo), [plan]);
	assert.deepEqual(
		groupShardPlans(plan, ["pr-affected"], repo.workspaces, repo),
		[plan],
	);
	const covered = new Set<string>();
	for (let i = 0; i < 3; i++) {
		const pair = groupShardPlans(
			plan,
			[`workspace-tests:${i}/6`, `workspace-tests:${5 - i}/6`],
			repo.workspaces,
			repo,
		);
		assert.equal(pair.length, 2);
		for (const shard of pair) {
			assert.equal(shard.mode, "scoped");
			if (shard.mode !== "scoped") continue;
			for (const dir of shard.full) {
				assert.ok(full.includes(dir), dir);
				covered.add(dir);
			}
		}
	}
	assert.deepEqual([...covered].sort(), [...full].sort());
});

test("includes the hello-bindle fixture when installing for CLI tests", () => {
	const dirs = workspaceInstallDirs(
		readWorkspace(process.cwd()),
		[],
		["apps/cli"],
	);
	assert.ok(dirs?.includes("./examples/hello-bindle"));
});

test("includes the CD Vercel Yard workspace and its declared dependencies for CLI tests", () => {
	const workspaces = readWorkspace(process.cwd());
	const dirs = workspaceInstallDirs(workspaces, [], ["apps/cli"]);
	assert.ok(dirs);
	const selected = new Set(
		workspaces
			.filter(({ dir }) => dirs.includes(`./${dir}`))
			.map(({ name }) => name),
	);
	const yard = workspaces.find(({ name }) => name === "@hobo/cd-vercel");
	assert.ok(yard);
	assert.ok(selected.has(yard.name));
	for (const dependency of [
		"@hobo/camps",
		"@hobo/cd",
		"@hobo/core",
		"@hobo/junctions",
		"@hobo/yard-vercel",
	]) {
		assert.ok(yard.dependencies.includes(dependency));
		assert.ok(selected.has(dependency), dependency);
	}
	assert.equal(
		workspaceInstallDirs(
			workspaces.filter(({ name }) => name !== yard.name),
			[],
			["apps/cli"],
		),
		undefined,
	);
});

test("redistributes only when the outstanding queue work is still broad", () => {
	for (const count of [1, 2, 3, 4, 8]) {
		const workspace = Array.from(
			{ length: count },
			(_, i) => `workspace-tests:${i}/${count}`,
		);
		const lanes = [
			"pr-gate-validation",
			...workspace,
			"release-integration:0/1",
		];
		assert.equal(
			checkpointScope(lanes, false, () => lanes.join(",")),
			count === 4 || count === 8 ? "redistribute=true\n" : "",
		);
		assert.equal(
			checkpointScope(lanes, true, () => lanes.join(",")),
			count === 4 || count === 8
				? "redistribute=true\npartial=true\n"
				: "verified-impact=true\nplugin-only=false\n",
		);
		assert.equal(
			checkpointScope(lanes, false, () => lanes.slice(0, -1).join(",")),
			count === 4 || count === 8 ? "redistribute=true\npartial=true\n" : "",
		);
		assert.equal(
			checkpointScope(
				lanes,
				false,
				() => "pr-gate-validation,release-integration:0/1",
			),
			"",
		);
	}
});

test("keeps the installed lockfile complete for the registered MCP launcher", () => {
	const cli = "apps/cli";
	const plan = {
		mode: "scoped",
		full: [],
		subsets: new Map<string, string[]>(),
		skipped: [],
	} as const;
	assert.ok(needsWorkspaceLockfile({ ...plan, full: [cli] }));
	assert.ok(
		needsWorkspaceLockfile({
			...plan,
			vitestShards: new Map([[cli, { count: 2, indexes: [0] }]]),
		}),
	);
	plan.subsets.set(cli, ["test/help.test.ts"]);
	assert.equal(needsWorkspaceLockfile(plan), false);
	for (const file of [
		"test/mcp-cold-start.test.ts",
		"test/evals/owner-ceremony-smoke.eval.test.ts",
	]) {
		plan.subsets.set(cli, [file]);
		assert.ok(needsWorkspaceLockfile(plan));
	}
});

test("provider installs cover every lane build filter and exclude unrelated apps", () => {
	const packages = readWorkspace();
	for (const lane of [
		"aws-emulator",
		"cloudflare-workerd",
		"cloudflare-container",
	]) {
		const dirs = new Set(providerInstallDirs(lane));
		const source = readFileSync(`scripts/ci/lanes/${lane}.sh`, "utf8");
		const seeds = [...source.matchAll(/--filter=(\S+)/gu)].map(
			(match) => match[1],
		);
		assert.ok(seeds.length > 0);
		if (lane === "cloudflare-workerd")
			assert.ok(dirs.has("./packages/internal/economics/dispatcher"));
		for (const name of seeds) {
			const pkg = packages.find((p) => p.name === name);
			assert.ok(pkg && dirs.has(`./${pkg.dir}`), name);
		}
		assert.ok(
			dirs.has(".") && !dirs.has("./apps/site") && !dirs.has("./apps/cli"),
		);
	}
	assert.throws(() => providerInstallDirs("unknown"));
});

test("scopes the pr-affected install to ci-dagger, affected packages and their cross-package builds", () => {
	const workspaces = readWorkspace(process.cwd());
	const dirOf = (name: string) => {
		const pkg = workspaces.find((entry) => entry.name === name);
		assert.ok(pkg);
		return pkg.dir;
	};
	const sqlite = dirOf("@hobo/data-sqlite");
	const tasks = (dir: string) =>
		dir === sqlite
			? { "test:unit": { dependsOn: ["@hobo/data-node-sqlite#build"] } }
			: {};
	const seeds = affectedInstallSeeds(
		{ mode: "filtered", filters: [`--filter=./${sqlite}`] },
		workspaces,
		tasks,
		{},
	);
	assert.ok(seeds);
	assert.deepEqual(seeds.slice(0, 2), ["@hobo/ci-dagger", "@hobo/data-sqlite"]);
	assert.ok(seeds.includes("@hobo/data-node-sqlite"));
	assert.ok(seeds.length < workspaces.length);
	assert.deepEqual(
		affectedInstallSeeds(
			{ mode: "skip", reason: "docs" },
			workspaces,
			tasks,
			{},
		),
		["@hobo/ci-dagger"],
	);
	assert.equal(
		affectedInstallSeeds(
			{ mode: "all", reason: "root" },
			workspaces,
			tasks,
			{},
		),
		undefined,
	);
	assert.equal(
		affectedInstallSeeds(
			{ mode: "filtered", filters: ["--filter=./not/a/package"] },
			workspaces,
			tasks,
			{},
		),
		undefined,
	);
	assert.equal(
		affectedInstallSeeds(
			{ mode: "filtered", filters: [`--filter=./${sqlite}`] },
			workspaces,
			() => ({ lint: { dependsOn: ["@hobo/data-node-sqlite#test"] } }),
			{},
		),
		undefined,
	);
});

test("plans a stack top's pull request against its main merge base", () => {
	const saved = { ...process.env };
	const stackBase = "a".repeat(40);
	try {
		Object.assign(process.env, {
			EVENT_NAME: "pull_request",
			PR_STACK_BASE: stackBase,
		});
		assert.deepEqual(verificationContext(), {
			event: "pull_request",
			base: stackBase,
		});
	} finally {
		process.env = saved;
	}
});
