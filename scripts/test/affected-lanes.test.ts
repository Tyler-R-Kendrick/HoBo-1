import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
	affectedLanes,
	mainGateScope,
	packageLaneGlobs,
	type ReadRootFile,
	remainingChecks,
} from "../ci/affected-lanes.mts";
import { parseWorkspaceGlobs } from "../lib/workspace-packages.mts";

const present = (): boolean => true;
type RootVersions = {
	readonly base?: string;
	readonly head: string;
};

function rootReader(
	files: Readonly<Record<string, RootVersions>>,
): ReadRootFile {
	return (path, side) => {
		const versions = files[path];
		return side === "base" ? versions?.base : versions?.head;
	};
}

function lanesWithRoots(
	paths: readonly string[],
	files: Readonly<Record<string, RootVersions>>,
) {
	return affectedLanes(paths, present, undefined, rootReader(files));
}

describe("affected-lanes", () => {
	it("skips when no package-lane input changed", () => {
		for (const path of [
			".github/workflows/hobo-ci.yml",
			".github/actions/setup-pnpm/action.yml",
			"scripts/dev/preflight.mts",
		])
			assert.equal(affectedLanes([path], present).mode, "skip");
		assert.equal(
			affectedLanes(["README.md", "docs/a.md"], present).mode,
			"skip",
		);
		assert.equal(
			affectedLanes([".changeset/brave-cats.md"], present).mode,
			"skip",
		);
	});

	for (const path of [
		"pnpm-workspace.yaml",
		"package.json",
		"turbo.json",
		"tsconfig.base.json",
		"biome.json",
		".npmrc",
		"mise.toml",
		"vendor/ts-autocode",
		"docs/../pnpm-lock.yaml",
	]) {
		it(`runs everything when ${path} changes`, () => {
			const lanes = affectedLanes(["README.md", path], present);
			assert.equal(lanes.mode, "all");
		});
	}

	it("runs everything for an empty diff instead of passing vacuously", () => {
		assert.equal(affectedLanes([], present).mode, "all");
		assert.equal(affectedLanes(["", "  "], present).mode, "all");
	});

	it("runs everything when a changed package was deleted", () => {
		const lanes = affectedLanes(
			["packages/internal/ci/gone/src/a.ts"],
			() => false,
		);
		assert.equal(lanes.mode, "all");
	});

	it("runs everything when only pnpm-lock.yaml changes", () => {
		assert.equal(affectedLanes(["pnpm-lock.yaml"], present).mode, "all");
	});

	it("filters packages when pnpm-lock.yaml changes alongside them", () => {
		const lanes = affectedLanes(
			["pnpm-lock.yaml", "packages/internal/ci/core/src/a.ts"],
			present,
		);
		assert.deepEqual(lanes, {
			mode: "filtered",
			filters: ["--filter=./packages/internal/ci/core"],
		});
	});

	it("filters exactly the changed packages and examples", () => {
		const lanes = affectedLanes(
			[
				"packages/internal/ci/core/src/a.ts",
				"packages/internal/ci/core/README.md",
				"examples/hello/x.ts",
			],
			present,
		);
		assert.deepEqual(lanes, {
			mode: "filtered",
			filters: [
				"--filter=./examples/hello",
				"--filter=./packages/internal/ci/core",
			],
		});
	});

	it("filters a package inside a workspace group, not the whole workspace", () => {
		const lanes = affectedLanes(
			[
				"packages/internal/providers/data/neon/test/a.test.ts",
				"packages/internal/providers/iac/pulumi/src/a.ts",
			],
			present,
		);
		assert.deepEqual(lanes, {
			mode: "filtered",
			filters: [
				"--filter=./packages/internal/providers/data/neon",
				"--filter=./packages/internal/providers/iac/pulumi",
			],
		});
	});

	it("runs everything for a group-level file or a deleted grouped package", () => {
		assert.equal(
			affectedLanes(["packages/internal/providers/README.md"], present).mode,
			"all",
		);
		const gone = affectedLanes(
			["packages/internal/providers/provider-gone/src/a.ts"],
			(path) =>
				path !== "packages/internal/providers/provider-gone/package.json",
		);
		assert.equal(gone.mode, "all");
	});

	it("routes agent-plugin edits to the CLI lane that tests the bundle", () => {
		const manifests = new Set([
			"apps/cli/package.json",
			"apps/relay/package.json",
		]);
		const isFile = (path: string) => manifests.has(path);
		assert.deepEqual(
			affectedLanes(
				["apps/agent-plugin/plugin.json", "apps/relay/src/a.ts"],
				isFile,
			),
			{
				mode: "filtered",
				filters: ["--filter=./apps/cli", "--filter=./apps/relay"],
			},
		);
		assert.deepEqual(
			affectedLanes(["apps/agent-plugin/src/bitwarden-sdk-napi.mts"], isFile),
			{ mode: "filtered", filters: ["--filter=./apps/cli"] },
		);
	});

	it("resolves the nearest package of a packages/<family>/<member> layout", () => {
		const familyLayout = packageLaneGlobs(
			parseWorkspaceGlobs(
				'packages:\n  - "site"\n  - "packages/internal/*/*"\n  - "packages/internal/providers/*/*"\n  - "apps/*"\n  - "tools/*"\n',
			),
		);
		const isFile = (path: string) =>
			!path.startsWith("tools/pins/") &&
			!path.startsWith("tools/oxlint/") &&
			path !== "packages/internal/ci/gone/package.json";
		assert.deepEqual(
			affectedLanes(
				[
					"apps/relay/src/a.ts",
					"packages/internal/ci/core/test/a.test.ts",
					"apps/cli/src/main.ts",
					"tools/schema-tools/src/cli.ts",
					"tools/pins/siblings.json",
					"tools/oxlint/anti-slop/index.ts",
					"site/src/page.astro",
				],
				isFile,
				familyLayout,
			),
			{
				mode: "filtered",
				filters: [
					"--filter=./apps/cli",
					"--filter=./apps/relay",
					"--filter=./packages/internal/ci/core",
					"--filter=./tools/schema-tools",
				],
			},
		);
		assert.equal(
			affectedLanes(["packages/internal/ci/README.md"], isFile, familyLayout)
				.mode,
			"all",
		);
		assert.equal(
			affectedLanes(
				["packages/internal/ci/gone/src/a.ts"],
				isFile,
				familyLayout,
			).mode,
			"all",
		);
	});

	it("reads the package lanes from every pnpm-workspace.yaml glob under packages, examples, apps and tools", () => {
		const globs = packageLaneGlobs(
			parseWorkspaceGlobs(
				readFileSync(
					new URL("../../pnpm-workspace.yaml", import.meta.url),
					"utf8",
				),
			),
		);
		for (const glob of [
			"packages/internal/ci/*",
			"packages/internal/core/*",
			"packages/internal/runtime/*",
			"packages/internal/providers/cloud/*",
			"packages/internal/providers/packs/*",
			"packages/internal/providers/iac/*",
			"apps/*",
			"tools/*",
			"examples/*",
		])
			assert.ok(globs.includes(glob), glob);
		assert.ok(!globs.includes("site"));
		assert.ok(!globs.some((glob) => glob.startsWith("src/")));
		assert.ok(!globs.some((glob) => glob.startsWith("external/")));
	});

	it("a package change is never dropped by an inert sibling", () => {
		const lanes = affectedLanes(["docs/x.md", "apps/cli/src/a.ts"], present);
		assert.equal(lanes.mode, "filtered");
	});

	it("filters a package alongside a scripts-only package.json change", () => {
		const files = {
			"package.json": {
				base: JSON.stringify({ name: "hobo", scripts: { "test:unit": "old" } }),
				head: JSON.stringify({ name: "hobo", scripts: { "test:unit": "new" } }),
			},
		};
		assert.deepEqual(
			lanesWithRoots(
				["package.json", "packages/internal/core/commands/src/a.ts"],
				files,
			),
			{
				mode: "filtered",
				filters: ["--filter=./packages/internal/core/commands"],
			},
		);
	});

	it("skips a scripts-only package.json change without package paths", () => {
		const files = {
			"package.json": {
				base: JSON.stringify({ scripts: { "test:unit:root:0": "old" } }),
				head: JSON.stringify({ scripts: { "test:unit:root:0": "new" } }),
			},
		};
		assert.equal(lanesWithRoots(["package.json"], files).mode, "skip");
	});

	it("runs everything when package.json devDependencies change", () => {
		const files = {
			"package.json": {
				base: JSON.stringify({ devDependencies: { esbuild: "1" } }),
				head: JSON.stringify({ devDependencies: { esbuild: "2" } }),
			},
		};
		assert.equal(lanesWithRoots(["package.json"], files).mode, "all");
	});

	it("does not widen for a turbo.json root task change", () => {
		const files = {
			"turbo.json": {
				base: JSON.stringify({
					tasks: { build: {}, "//#test:unit:root:0": { inputs: ["old"] } },
				}),
				head: JSON.stringify({
					tasks: { build: {}, "//#test:unit:root:0": { inputs: ["new"] } },
				}),
			},
		};
		assert.deepEqual(
			lanesWithRoots(
				["turbo.json", "packages/internal/core/commands/src/a.ts"],
				files,
			),
			{
				mode: "filtered",
				filters: ["--filter=./packages/internal/core/commands"],
			},
		);
	});

	for (const { change, base, head } of [
		{
			change: "added",
			base: { globalDependencies: [] },
			head: { globalDependencies: ["ci.json"] },
		},
		{
			change: "removed",
			base: { globalDependencies: ["turbo.json"] },
			head: { globalDependencies: [] },
		},
	]) {
		it(`runs everything when a turbo.json globalDependencies entry is ${change}`, () => {
			const files = {
				"turbo.json": {
					base: JSON.stringify(base),
					head: JSON.stringify(head),
				},
			};
			assert.deepEqual(lanesWithRoots(["turbo.json"], files), {
				mode: "all",
				reason: "workspace-wide input changed: turbo.json",
			});
			assert.deepEqual(
				mainGateScope(["turbo.json"], present, rootReader(files)),
				{
					mode: "repo-wide",
					reason: "workspace-wide input changed: turbo.json",
				},
			);
		});
	}

	it("runs everything when turbo.json globalEnv changes", () => {
		const files = {
			"turbo.json": {
				base: JSON.stringify({ globalEnv: [] }),
				head: JSON.stringify({ globalEnv: ["CI"] }),
			},
		};
		assert.equal(lanesWithRoots(["turbo.json"], files).mode, "all");
	});

	it("runs everything when a non-root turbo.json task changes", () => {
		const files = {
			"turbo.json": {
				base: JSON.stringify({ tasks: { test: { inputs: ["old"] } } }),
				head: JSON.stringify({ tasks: { test: { inputs: ["new"] } } }),
			},
		};
		assert.equal(lanesWithRoots(["turbo.json"], files).mode, "all");
	});

	it("selects only the package a turbo.json package task names", () => {
		const files = {
			"turbo.json": {
				base: JSON.stringify({
					tasks: {
						build: { dependsOn: ["^build"] },
						"//#test:unit:root:0": { inputs: ["old"] },
					},
				}),
				head: JSON.stringify({
					tasks: {
						build: { dependsOn: ["^build"] },
						"//#test:unit:root:0": { inputs: ["new"] },
						"@hobo/cli#build": {
							dependsOn: ["^build", "@hobo/bindles-hono#build"],
						},
					},
				}),
			},
		};
		assert.deepEqual(lanesWithRoots(["turbo.json"], files), {
			mode: "filtered",
			filters: ["--filter=./apps/cli"],
		});
		assert.deepEqual(
			lanesWithRoots(
				["turbo.json", "packages/internal/core/commands/src/a.ts"],
				files,
			),
			{
				mode: "filtered",
				filters: [
					"--filter=./apps/cli",
					"--filter=./packages/internal/core/commands",
				],
			},
		);
		assert.deepEqual(
			mainGateScope(["turbo.json"], present, rootReader(files)),
			{ mode: "affected" },
		);
	});

	it("still widens when a shared turbo task changes beside a package task", () => {
		const files = {
			"turbo.json": {
				base: JSON.stringify({ tasks: { test: { inputs: ["old"] } } }),
				head: JSON.stringify({
					tasks: {
						test: { inputs: ["new"] },
						"@hobo/cli#build": { dependsOn: ["^build"] },
					},
				}),
			},
		};
		assert.deepEqual(lanesWithRoots(["turbo.json"], files), {
			mode: "all",
			reason: "workspace-wide input changed: turbo.json",
		});
	});

	it("runs everything when a turbo.json package task names an unknown package", () => {
		const files = {
			"turbo.json": {
				base: JSON.stringify({ tasks: {} }),
				head: JSON.stringify({
					tasks: { "@hobo/not-a-workspace-package#build": { outputs: [] } },
				}),
			},
		};
		assert.deepEqual(lanesWithRoots(["turbo.json"], files), {
			mode: "all",
			reason:
				"turbo.json task names a package outside the workspace: @hobo/not-a-workspace-package",
		});
	});

	it("runs everything for missing or unparsable root versions", () => {
		const cases: Readonly<Record<string, RootVersions>>[] = [
			{ "package.json": { head: JSON.stringify({ scripts: {} }) } },
			{ "package.json": { base: "{", head: JSON.stringify({ scripts: {} }) } },
			{ "turbo.json": { base: JSON.stringify({ tasks: {} }), head: "{" } },
		];
		for (const [index, files] of cases.entries()) {
			const path = index === 2 ? "turbo.json" : "package.json";
			assert.equal(lanesWithRoots([path], files).mode, "all");
		}
	});

	const branchDiffPaths = [
		"package.json",
		"turbo.json",
		"packages/internal/core/commands/src/a.ts",
		"packages/internal/economics/pricing/test/a.test.ts",
	];

	function branchDiffFiles(globalDependencies?: {
		readonly base: readonly string[];
		readonly head: readonly string[];
	}) {
		return {
			"package.json": {
				base: JSON.stringify({ scripts: { "test:unit:root:0": "0/4" } }),
				head: JSON.stringify({
					scripts: { "test:unit:root:0": "0/9", "test:unit:root:8": "8/9" },
				}),
			},
			"turbo.json": {
				base: JSON.stringify({
					globalDependencies: globalDependencies?.base,
					tasks: {
						build: { dependsOn: ["^build"] },
						"//#test:unit:root:0": { inputs: ["test/**"] },
					},
				}),
				head: JSON.stringify({
					globalDependencies: globalDependencies?.head,
					tasks: {
						build: { dependsOn: ["^build"] },
						"//#test:unit:root:0": { inputs: ["test/a/**"] },
						"//#test:unit:root:8": { inputs: ["test/b/**"] },
					},
				}),
			},
		};
	}

	it("widens this branch's diff for its globalDependencies removal", () => {
		assert.deepEqual(
			lanesWithRoots(
				branchDiffPaths,
				branchDiffFiles({ base: ["turbo.json"], head: [] }),
			),
			{ mode: "all", reason: "workspace-wide input changed: turbo.json" },
		);
	});

	it("keeps this branch's scripts and root tasks scoped without the globalDependencies edit", () => {
		assert.deepEqual(lanesWithRoots(branchDiffPaths, branchDiffFiles()), {
			mode: "filtered",
			filters: [
				"--filter=./packages/internal/core/commands",
				"--filter=./packages/internal/economics/pricing",
			],
		});
	});

	it("CLI prints --filter=* for workspace-wide changes and nothing for inert ones", () => {
		const run = (input: string): string =>
			execFileSync(
				"node",
				[
					"--experimental-strip-types",
					"--no-warnings",
					"scripts/ci/affected-lanes.mts",
				],
				{
					encoding: "utf8",
					input,
					stdio: ["pipe", "pipe", "ignore"],
				},
			);
		assert.equal(run("pnpm-lock.yaml\n"), "--filter=*\n");
		assert.equal(run("package.json\n"), "--filter=*\n");
		assert.equal(run("turbo.json\n"), "--filter=*\n");
		assert.equal(run("README.md\n"), "");
		assert.equal(
			run("packages/internal/ci/core/src/a.ts\n"),
			"--filter=./packages/internal/ci/core\n",
		);
	});
});

describe("main-gate scope", () => {
	it("is affected-only for package, script, doc and feature changes", () => {
		for (const paths of [
			["packages/internal/ci/core/src/a.ts"],
			["scripts/dev/run-tests.ts", "docs/a.md"],
			["test/features/a.feature", "test/features/cucumber.yaml"],
			[".github/workflows/hobo-ci.yml"],
			[".github/actions/turbo-cache/action.yml", "docs/ci/performance.md"],
		])
			assert.deepEqual(mainGateScope(paths, present), { mode: "affected" });
	});

	it("passes root readers through to affected-lane scoping", () => {
		const files = {
			"package.json": {
				base: JSON.stringify({ scripts: { "test:unit": "old" } }),
				head: JSON.stringify({ scripts: { "test:unit": "new" } }),
			},
		};
		assert.deepEqual(
			mainGateScope(["package.json"], present, rootReader(files)),
			{ mode: "affected" },
		);
	});

	for (const path of [
		"mise.lock",
		"mise.toml",
		"pnpm-lock.yaml",
		"package.json",
		"turbo.json",
	]) {
		it(`is repo-wide when ${path} changes`, () => {
			assert.equal(
				mainGateScope(["README.md", path], present).mode,
				"repo-wide",
			);
		});
	}

	describe("toolchain pins", () => {
		const TOML = [
			"[tools]",
			'cue = "0.18.0"',
			'betterleaks = "1.10.1"',
			'node = "24"',
			'pnpm = "10.33.4"',
			'shellcheck = "0.10.0"',
			'turbo = "2.11.10"',
			"",
			"[env]",
			'HOBO_MISE = "1"',
			"",
		].join("\n");
		const LOCK = [
			"lockfile_version = 3",
			"",
			"[[tools.node]]",
			'version = "24.22.2"',
			'backend = "core:node"',
			"",
			'[tools.node."platforms.linux-x64"]',
			'checksum = "sha256:aaaa"',
			"",
			"[[tools.turbo]]",
			'version = "2.11.10"',
			"",
		].join("\n");
		const SYFT_LOCK = [
			"[[tools.syft]]",
			'version = "1.56.0"',
			'backend = "aqua:anchore/syft"',
			"",
			'[tools.syft."platforms.linux-x64"]',
			'checksum = "sha256:bbbb"',
			"",
		].join("\n");
		const withSyft = TOML.replace(
			'shellcheck = "0.10.0"',
			'shellcheck = "0.10.0"\nsyft = "1.56.0"',
		);
		const lanes = (head: string, paths = ["mise.toml"]) =>
			lanesWithRoots(paths, { "mise.toml": { base: TOML, head } });

		it("does not run the workspace for a pin no package task runs", () => {
			assert.equal(lanes(withSyft).mode, "skip");
			assert.deepEqual(
				lanes(withSyft, ["mise.toml", "packages/internal/ci/core/src/a.ts"]),
				{
					mode: "filtered",
					filters: ["--filter=./packages/internal/ci/core"],
				},
			);
			assert.equal(
				lanes(TOML.replace('betterleaks = "1.10.1"', 'betterleaks = "1.11.0"'))
					.mode,
				"skip",
			);
			assert.equal(
				lanes(TOML.replace('shellcheck = "0.10.0"\n', "")).mode,
				"skip",
			);
		});

		it("runs the workspace when a tool package tasks run changes", () => {
			for (const head of [
				TOML.replace('node = "24"', 'node = "26"'),
				TOML.replace('pnpm = "10.33.4"', 'pnpm = "10.34.0"'),
				TOML.replace('turbo = "2.11.10"', 'turbo = "2.12.0"'),
				TOML.replace('cue = "0.18.0"', 'cue = "0.15.0"'),
			])
				assert.equal(lanes(head).mode, "all");
		});

		it("runs the workspace for an unlisted tool, another section or a missing side", () => {
			assert.equal(
				lanes(TOML.replace("[env]", 'zig = "0.13.0"\n\n[env]')).mode,
				"all",
			);
			assert.equal(
				lanes(withSyft.replace('HOBO_MISE = "1"', 'HOBO_MISE = "0"')).mode,
				"all",
			);
			assert.equal(lanes(`${TOML}\n[env]\nsyft = "1"\n`).mode, "all");
			assert.equal(
				lanesWithRoots(["mise.toml"], {
					"mise.toml": { head: withSyft },
				}).mode,
				"all",
			);
			assert.equal(affectedLanes(["mise.toml"], present).mode, "all");
		});

		it("keeps the main gate affected-only for a CI-only lock entry", () => {
			const scope = (head: string, toml = withSyft) =>
				mainGateScope(
					["mise.lock", "mise.toml"],
					present,
					rootReader({
						"mise.toml": { base: TOML, head: toml },
						"mise.lock": { base: LOCK, head },
					}),
				).mode;
			assert.equal(
				scope(LOCK.replace("[[tools.turbo]]", `${SYFT_LOCK}\n[[tools.turbo]]`)),
				"affected",
			);
			assert.equal(scope(LOCK.replace("24.22.2", "24.23.0")), "repo-wide");
			assert.equal(
				scope(LOCK.replace("sha256:aaaa", "sha256:cccc")),
				"repo-wide",
			);
			assert.equal(
				scope(LOCK, TOML.replace('node = "24"', 'node = "26"')),
				"repo-wide",
			);
		});

		it("ends a CI-only block at a commented header and reads a quoted name whole", () => {
			const scope = (base: string, head: string) =>
				mainGateScope(
					["mise.lock"],
					present,
					rootReader({ "mise.lock": { base, head } }),
				).mode;
			const commented = `${SYFT_LOCK}\n${LOCK.replace("[[tools.node]]", "[[tools.node]] # pinned")}`;
			assert.equal(
				scope(commented, commented.replace("24.22.2", "24.23.0")),
				"repo-wide",
			);
			const plugin = `${LOCK}\n[[tools."syft.plugin"]]\nversion = "1"\n`;
			assert.equal(
				scope(plugin, plugin.replace('version = "1"', 'version = "2"')),
				"repo-wide",
			);
			const env = `${TOML.replace("[env]", "[env] # shell")}syft = "1"\n`;
			assert.equal(
				lanesWithRoots(["mise.toml"], {
					"mise.toml": {
						base: env,
						head: env.replace('syft = "1"', 'syft = "2"'),
					},
				}).mode,
				"all",
			);
		});
	});

	it("is repo-wide for an empty diff or a deleted package", () => {
		assert.equal(mainGateScope([], present).mode, "repo-wide");
		assert.equal(
			mainGateScope(["packages/internal/ci/gone/src/a.ts"], () => false).mode,
			"repo-wide",
		);
	});

	it("CLI prints the scope", () => {
		const run = (input: string): string =>
			execFileSync(
				"node",
				[
					"--experimental-strip-types",
					"--no-warnings",
					"scripts/ci/affected-lanes.mts",
					"--main-gate",
				],
				{ encoding: "utf8", input, stdio: ["pipe", "pipe", "ignore"] },
			);
		assert.equal(run("packages/internal/ci/core/src/a.ts\n"), "affected\n");
		assert.equal(run(".github/workflows/hobo-ci.yml\n"), "affected\n");
		assert.equal(run("mise.lock\n"), "repo-wide\n");
	});

	it("checks affected generated-output drift on main pushes", () => {
		const workflow = readFileSync(
			"scripts/test/fixtures/legacy-hobo-fabric.yml",
			"utf8",
		);
		const mainStart = workflow.indexOf("  main-gate:");
		const main = workflow.slice(
			mainStart,
			workflow.indexOf("  data-live:", mainStart),
		);
		assert.match(
			main,
			/- name: Generated-output drift\n\s+if: github\.event_name == 'push' && github\.ref == 'refs\/heads\/main'\n\s+timeout-minutes: 8\n\s+run: >-\n\s+pnpm run codegen:check:affected &&\n\s+pnpm exec turbo run test --filter=@hobo\/schema-tools --concurrency=100%/u,
		);
	});

	it("a scoped turbo run leaves an unrelated package out", () => {
		const plan = execFileSync(
			"node_modules/.bin/turbo",
			[
				"run",
				"test",
				"--filter=...{./packages/internal/providers/ci/dagger}",
				"--dry=json",
			],
			{
				encoding: "utf8",
				maxBuffer: 16 * 1024 * 1024,
				stdio: ["ignore", "pipe", "ignore"],
			},
		);
		const tasks = [...plan.matchAll(/"taskId":\s*"([^"]+)"/g)].map(
			(match) => match[1],
		);
		assert.ok(tasks.includes("@hobo/ci-dagger#test"));
		assert.ok(!tasks.includes("@hobo/data-eventstore-sqlite#test"));
	});
});

it("retains unproven unit tasks, browser contexts, different commands and lifecycle hooks", () => {
	const command = "vitest run test/";
	const tasks = ["a", "b", "c", "d", "data-wasm-sqlite"].map((directory) => ({
		task: "test:unit",
		taskId: `@hobo/${directory}#test:unit`,
		command,
		directory,
	}));
	const remaining = remainingChecks(
		tasks,
		{
			rootLint: true,
			workspaceSuites: new Set([
				"@hobo/a",
				"@hobo/b",
				"@hobo/c",
				"@hobo/data-wasm-sqlite",
			]),
		},
		(dir) => ({
			test: dir === "b" ? "vitest run" : command,
			"test:unit": command,
			"posttest:unit": dir === "c" ? "verify" : "",
		}),
	);
	assert.deepEqual(
		remaining,
		tasks.slice(1).map((t) => t.taskId),
	);
});

it("only shares plain package Biome checks with mandatory full PR lint", () => {
	const command =
		"node --experimental-strip-types --no-warnings ../../scripts/checks/lint.mts --engine=biome --here";
	const tasks = [
		"plain",
		"hook",
		"custom",
		"hasDependency",
		"manifestMismatch",
		"unknown",
	].map((name) => ({
		task: "lint",
		taskId: `@hobo/${name}#lint`,
		command: name === "custom" ? "biome check ." : command,
		dependencies:
			name === "unknown"
				? undefined
				: name === "hasDependency"
					? ["@hobo/other#build"]
					: [],
		directory: `apps/${name}`,
	}));
	const manifest = (dir: string) => ({
		lint: dir === "apps/manifestMismatch" ? "other" : command,
		prelint: dir === "apps/hook" ? "prepare" : "",
	});
	const covered = { rootLint: true, workspaceSuites: new Set<string>() };
	assert.deepEqual(remainingChecks(tasks, covered, manifest), [
		"test:unit",
		...tasks.slice(1).map((t) => t.taskId),
	]);
	assert.deepEqual(
		remainingChecks(tasks, { ...covered, rootLint: false }, manifest),
		["test:unit", "lint"],
	);
	const bridge = {
		task: "lint",
		taskId: "@hobo/bridge#lint",
		directory: "apps/bridge",
		command: "<NONEXISTENT>",
		dependencies: ["@hobo/custom#verify"],
	};
	assert.deepEqual(remainingChecks([...tasks, bridge], covered, manifest), [
		"lint",
		"test:unit",
	]);
});
