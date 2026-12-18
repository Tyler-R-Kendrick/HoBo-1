import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import type { Workspace } from "../ci/job-scope.mts";
import {
	BUILT_PACKAGES,
	DRIVERS,
	diskSkillTree,
	type SkillTree,
	stateMachineReach,
	stateMachineScope,
	stateMachineSelection,
} from "../ci/state-machine-scope.mts";
import { testRunner } from "./support/test-runner.ts";

const { describe, it } = await testRunner();

const builtDirs = new Map([
	["@hobo/economics-dispatcher", "packages/internal/economics/dispatcher"],
	["@hobo/ci-core", "packages/internal/ci/core"],
	["@hobo/cd-core", "packages/internal/cd/core"],
	["@hobo/identity-core", "packages/internal/identity/core"],
	["@hobo/data-eventstore-sqlite", "packages/internal/data/eventstore-sqlite"],
	["@hobo/runtime-core", "packages/internal/runtime/core"],
]);

const baseWorkspaces: readonly Workspace[] = [
	...BUILT_PACKAGES.map((name) => ({
		dir: builtDirs.get(name) ?? name,
		name,
		dependencies: name === "@hobo/cd-core" ? ["@hobo/data-events", "zod"] : [],
	})),
	{
		dir: "packages/internal/data/events",
		name: "@hobo/data-events",
		dependencies: ["@hobo/wire"],
	},
	{ dir: "packages/wire", name: "@hobo/wire", dependencies: [] },
	{
		dir: "packages/internal/economics/pricing",
		name: "@hobo/economics-pricing",
		dependencies: [],
	},
	{
		dir: "packages/internal/economics/broker",
		name: "@hobo/economics-broker",
		dependencies: [],
	},
	{
		dir: "packages/internal/core/kernel",
		name: "@hobo/core",
		dependencies: [],
	},
	{ dir: "packages/site", name: "@hobo/site", dependencies: [] },
	{
		dir: "packages/internal/providers/provider-x",
		name: "@hobo/provider-x",
		dependencies: [],
	},
];

const baseFiles = {
	...Object.fromEntries(DRIVERS.map((path) => [path, "#!/usr/bin/env bash\n"])),
	".agents/skills/verify-a/VERIFY.md": [
		"## Covered code",
		"- `packages/internal/economics/pricing/src/{quote,state}.ts`: selection.",
		"- `src/quote.ts` relative to its package.",
		"- `scripts/lib/helper.sh` and `scripts/fixtures/` hold the fixtures.",
	].join("\n"),
	".agents/skills/verify-a/tests/check.mts": [
		"import { spawnSync } from 'node:child_process';",
		"import { load } from './lib/load.mts';",
		"const source = path.resolve('packages/internal/economics/broker/src/budget.ts');",
		"const { x } = await import(pathToFileURL(source).href);",
		"const model = new URL('../models/A.tla', import.meta.url);",
		"spawnSync('bash', ['scripts/run-it.sh']);",
		"// import { gone } from './gone.mts';",
	].join("\n"),
	".agents/skills/verify-a/tests/lib/load.mts":
		'import { y } from "@hobo/core";\nexport const load = y;',
	".agents/skills/verify-a/models/A.tla": "---- MODULE A ----",
	".agents/skills/verify-a/mutations/copy.py":
		"shutil.copy2(repo / 'AGENTS.md', root / 'AGENTS.md')",
	"scripts/run-it.sh": 'source "$ROOT/scripts/lib/run-lib.sh"\n',
	"scripts/lib/run-lib.sh": "echo ok\n",
	"scripts/lib/helper.sh": "echo help\n",
	"scripts/fixtures/a.json": "{}",
	"packages/internal/economics/pricing/src/quote.ts": "export {};",
	"AGENTS.md": "# rules",
} satisfies Record<string, string>;

const baseDirs = [
	"packages",
	"scripts",
	"scripts/lib",
	"scripts/fixtures",
	"src",
	"packages/internal/economics/pricing/src",
];

function memoryTree(
	files: Record<string, string | undefined> = {},
	workspaces: readonly Workspace[] = baseWorkspaces,
): SkillTree {
	const contents = new Map(
		Object.entries({ ...baseFiles, ...files }).filter(
			(entry): entry is [string, string] => entry[1] !== undefined,
		),
	);
	const isPackageFile = (path: string) =>
		workspaces.some((ws) => path === `${ws.dir}/package.json`);
	return {
		read: (path) => contents.get(path),
		isFile: (path) => contents.has(path) || isPackageFile(path),
		isDir: (path) =>
			baseDirs.includes(path) ||
			workspaces.some((ws) => ws.dir === path) ||
			[...contents.keys()].some((file) => file.startsWith(`${path}/`)),
		list: (dir) =>
			[...contents.keys()].filter((path) => path.startsWith(`${dir}/`)),
		workspaces,
	};
}

describe("state-machine-scope", () => {
	it("reaches the built packages, the packages and files the skills name, and their workspace dependencies", () => {
		const reached = stateMachineReach(memoryTree());
		assert.ok(!("unscoped" in reached), JSON.stringify(reached));
		assert.deepEqual([...reached.packages].sort(), [
			"packages/internal/cd/core",
			"packages/internal/ci/core",
			"packages/internal/core/kernel",
			"packages/internal/data/events",
			"packages/internal/data/eventstore-sqlite",
			"packages/internal/economics/broker",
			"packages/internal/economics/dispatcher",
			"packages/internal/economics/pricing",
			"packages/internal/identity/core",
			"packages/internal/runtime/core",
			"packages/wire",
		]);
		for (const file of [
			"scripts/checks/all-state-machines.sh",
			"scripts/checks/state-machine.sh",
			"scripts/run-it.sh",
			"scripts/lib/run-lib.sh",
			"scripts/lib/helper.sh",
			".agents/skills/verify-a/tests/lib/load.mts",
			"AGENTS.md",
		])
			assert.ok(reached.files.has(file), file);
		assert.deepEqual([...reached.dirs].sort(), ["scripts/fixtures"]);
	});

	it("needs verification for every input the skills exercise", () => {
		for (const path of [
			".agents/skills/verify-a/VERIFY.md",
			".agents/skills/verify-new/tests/check.mts",
			"scripts/checks/all-state-machines.sh",
			"scripts/checks/state-machine.sh",
			"scripts/ci/state-machine-scope.mts",
			"scripts/ci/job-scope.mts",
			"scripts/ci/affected-lanes.mts",
			"scripts/run-it.sh",
			"scripts/lib/run-lib.sh",
			"scripts/fixtures/b.json",
			"package.json",
			"pnpm-lock.yaml",
			"pnpm-workspace.yaml",
			"turbo.json",
			"mise.toml",
			"mise.lock",
			"tsconfig.base.json",
			".github/workflows/hobo-ci.yml",
			".github/actions/turbo-cache/action.yml",
			".gitmodules",
			"tools/pins/siblings.json",
			"external/ts-autocode",
			"vitest.config.ts",
			"packages/internal/cd/core/src/fanout/schedule.ts",
			"packages/wire/src/index.ts",
			"packages/internal/economics/pricing/README.md",
			"packages/internal/core/kernel/src/index.ts",
			"AGENTS.md",
		])
			assert.equal(stateMachineScope([path], memoryTree()).needed, true, path);
	});

	it("skips when no changed path reaches the skills", () => {
		const scope = stateMachineScope(
			[
				"docs/ci/findings/0001-x.md",
				"site/src/pages/index.astro",
				".github/workflows/release-hobo.yml",
				".claude/skills/impeccable/SKILL.md",
				"packages/site/src/a.ts",
				"packages/internal/providers/provider-x/src/a.ts",
				"scripts/ci/proven-tree.mts",
			],
			memoryTree(),
		);
		assert.equal(scope.needed, false, scope.reason);
	});

	it("follows a generated workspace module from source on cold and warm runners", () => {
		const driver = ".agents/skills/verify-a/tests/install.mts";
		const dir = "packages/internal/providers/provider-x";
		const source = `${dir}/src/install.ts`;
		const output = `${dir}/dist/install.js`;
		const fixtures = {
			[driver]: `new URL("../../../../${output}", import.meta.url);`,
			[source]: "export {};",
		};
		const cold = memoryTree(fixtures);
		const warm = memoryTree({ ...fixtures, [output]: "export {};" });
		for (const tree of [cold, warm]) {
			assert.deepEqual(stateMachineSelection([source], tree).skills, [
				"verify-a",
			]);
			assert.deepEqual(stateMachineSelection(["docs/a.md"], tree).skills, []);
		}
		assert.equal(
			stateMachineSelection(
				["docs/a.md"],
				memoryTree({ ...fixtures, [source]: undefined }),
			).skills,
			"all",
		);
	});

	it("needs verification whenever the walk cannot be sure", () => {
		assert.equal(stateMachineScope([], memoryTree()).needed, true, "empty");
		assert.equal(
			stateMachineScope(["packages/internal/ci/gone/src/a.ts"], memoryTree())
				.needed,
			true,
			"removed package",
		);
		const doubtful = {
			"unresolvable relative import": {
				".agents/skills/verify-a/tests/check.mts":
					"import { x } from './missing.mts';",
			},
			"import outside the repository": {
				".agents/skills/verify-a/tests/check.mts":
					"import { x } from '../../../../../x.mts';",
			},
			"unreadable driver": { "scripts/checks/state-machine.sh": undefined },
		} satisfies Record<string, Record<string, string | undefined>>;
		for (const [label, files] of Object.entries(doubtful))
			assert.equal(
				stateMachineScope(["docs/a.md"], memoryTree(files)).needed,
				true,
				label,
			);
		const withoutSkills = Object.fromEntries(
			Object.keys(baseFiles)
				.filter((path) => path.startsWith(".agents/"))
				.map((path) => [path, undefined]),
		);
		assert.equal(
			stateMachineScope(["docs/a.md"], memoryTree(withoutSkills)).needed,
			true,
			"no skills",
		);
		assert.equal(
			stateMachineScope(
				["docs/a.md"],
				memoryTree(
					{},
					baseWorkspaces.filter((ws) => ws.name !== "@hobo/runtime-core"),
				),
			).needed,
			true,
			"missing built package",
		);
	});

	it("selects only the skills a change reaches", () => {
		const tree = memoryTree({
			".agents/skills/verify-b/VERIFY.md":
				"- `packages/internal/providers/provider-x/src/a.ts`: routing.",
			".agents/skills/verify-b/models/B.tla": "---- MODULE B ----",
		});
		const pick = (paths: string[]) => stateMachineSelection(paths, tree).skills;
		assert.deepEqual(
			pick(["packages/internal/providers/provider-x/src/a.ts"]),
			["verify-b"],
		);
		assert.deepEqual(
			pick(["packages/internal/economics/pricing/src/quote.ts"]),
			["verify-a"],
		);
		assert.deepEqual(pick([".agents/skills/verify-b/models/B.tla"]), [
			"verify-b",
		]);
		assert.deepEqual(
			pick([
				"packages/internal/providers/provider-x/src/a.ts",
				"packages/internal/economics/broker/src/budget.ts",
			]),
			["verify-a", "verify-b"],
		);
		assert.deepEqual(pick(["docs/a.md"]), []);
	});

	it("selects every skill when a change reaches no single one or is shared", () => {
		const tree = memoryTree({
			".agents/skills/verify-b/VERIFY.md":
				"- `packages/internal/providers/provider-x/src/a.ts`: routing.",
		});
		for (const paths of [
			[],
			[DRIVERS[0] ?? ""],
			["package.json"],
			["packages/internal/runtime/core/src/workflow.ts"],
		])
			assert.equal(
				stateMachineSelection(paths, tree).skills,
				"all",
				paths.join(","),
			);
	});

	it("widens a named path that is in no reached package to its nearest existing directory", () => {
		const tree = memoryTree({
			".agents/skills/verify-a/VERIFY.md": "- `src/absent/thing.ts`",
		});
		const reached = stateMachineReach(tree);
		assert.ok(!("unscoped" in reached));
		assert.ok(reached.dirs.has("src"));
		assert.equal(stateMachineScope(["src/other/x.ts"], tree).needed, true);
	});

	it("tracks a named file glob, including additions, removals and transitive imports", () => {
		const tree = memoryTree({
			".agents/skills/verify-a/VERIFY.md":
				"- `scripts/test/routing-regression.*.property.test.ts`",
			"scripts/test/routing-regression.live.property.test.ts":
				"import './support/routing-helper.ts';",
			"scripts/test/support/routing-helper.ts": "export {};",
			"scripts/test/build-agent-plugin-ci.test.ts": "export {};",
		});
		for (const path of [
			"scripts/test/routing-regression.live.property.test.ts",
			"scripts/test/routing-regression.absent.property.test.ts",
			"scripts/test/support/routing-helper.ts",
		]) {
			assert.deepEqual(stateMachineSelection([path], tree).skills, [
				"verify-a",
			]);
		}
		assert.deepEqual(
			stateMachineSelection(
				["scripts/test/build-agent-plugin-ci.test.ts"],
				tree,
			).skills,
			[],
		);
	});

	it("keeps unrelated plugin tests out of the routing, bootstrap and Yard proofs", () => {
		const changed = [
			"apps/agent-plugin/README.md",
			"apps/agent-plugin/plugin.json",
			"scripts/agent/build-plugin.mts",
			"scripts/test/build-agent-plugin-ci.test.ts",
		];
		assert.deepEqual(
			stateMachineSelection(changed, diskSkillTree()).skills,
			[],
		);
	});

	it("asks its scope before building the package closure", () => {
		const lane = readFileSync(
			"scripts/ci/lanes/state-machine-verification.sh",
			"utf8",
		);
		assert.ok(
			lane.indexOf("state-machine-verification.scope.sh") <
				lane.indexOf("pnpm exec turbo run build"),
			"the lane asks its scope before it builds",
		);
	});

	it("imports node builtins and the planning scripts only, so it runs before pnpm install", () => {
		const source = readFileSync("scripts/ci/state-machine-scope.mts", "utf8");
		const imports = [
			...source.matchAll(/^import [\s\S]*? from "([^"]+)";$/gm),
		].map((match) => match[1] ?? "");
		assert.deepEqual(
			imports.filter((name) => !name.startsWith("node:")).sort(),
			["../lib/read-stdin.mts", "./affected-lanes.mts", "./job-scope.mts"],
		);
	});

	it("prints whether verification is needed from the CLI", () => {
		const answer = (input: string) =>
			execFileSync(
				process.execPath,
				[
					"--experimental-strip-types",
					"--no-warnings",
					"scripts/ci/state-machine-scope.mts",
				],
				{ input, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"] },
			);
		assert.equal(answer("docs/a.md\n"), "false\n");
		assert.equal(answer("scripts/checks/state-machine.sh\n"), "true\n");
		assert.equal(answer(""), "true\n");
	});

	it("scopes the repository's own skills without giving up", () => {
		const tree = diskSkillTree();
		const reached = stateMachineReach(tree);
		assert.ok(!("unscoped" in reached), JSON.stringify(reached));
		const dirOf = new Map(tree.workspaces.map((ws) => [ws.name, ws.dir]));
		for (const name of BUILT_PACKAGES)
			assert.ok(reached.packages.has(dirOf.get(name) ?? name), name);
		const named = new Set<string>();
		for (const path of tree.list(".agents/skills"))
			if (/^\.agents\/skills\/verify-[^/]+\/VERIFY\.md$/u.test(path))
				for (const match of (tree.read(path) ?? "").matchAll(
					/`((?:packages|apps)\/[^`\s]+)\//gu,
				)) {
					const prefix = match[1] ?? "";
					const ws = tree.workspaces.find(
						(entry) =>
							prefix === entry.dir || prefix.startsWith(`${entry.dir}/`),
					);
					if (ws) named.add(ws.dir);
				}
		assert.ok(named.size > 0);
		for (const dir of named) assert.ok(reached.packages.has(dir), dir);
		for (const [name, dir] of dirOf)
			if (reached.packages.has(dir)) {
				const ws = tree.workspaces.find((entry) => entry.name === name);
				for (const dependency of ws?.dependencies ?? []) {
					const target = dirOf.get(dependency);
					if (target)
						assert.ok(reached.packages.has(target), `${name} -> ${dependency}`);
				}
			}
		assert.equal(
			stateMachineScope(["docs/ci/ci-performance.md"], tree).needed,
			false,
		);
		assert.equal(
			stateMachineScope(
				["packages/internal/cd/core/src/fanout/schedule.ts"],
				tree,
			).needed,
			true,
		);
	});
});
