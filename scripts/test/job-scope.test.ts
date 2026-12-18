import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { loadLanes } from "../ci/ci-lanes.mts";
import {
	diskTree,
	jobScope,
	reach,
	readWorkspaces,
	type Tree,
} from "../ci/job-scope.mts";
import { testRunner } from "./support/test-runner.ts";

const { describe, it } = await testRunner();

function memoryTree(files: Record<string, string>): Tree {
	const contents = new Map(Object.entries(files));
	return {
		read: (path) => contents.get(path),
		isFile: (path) => contents.has(path),
		workspaces: [
			{
				dir: "packages/internal/core/kernel",
				name: "@hobo/core",
				dependencies: [],
			},
			{
				dir: "packages/internal/core/commands",
				name: "@hobo/commands",
				dependencies: ["@hobo/core", "zod"],
			},
			{ dir: "packages/other", name: "@hobo/other", dependencies: [] },
			{
				dir: "packages/internal/providers/provider-x",
				name: "@hobo/provider-x",
				dependencies: [],
			},
			{
				dir: "tools/p",
				name: "@hobo/p",
				dependencies: [],
			},
		],
	};
}

const tree = memoryTree({
	"scripts/ci/entry.mts": [
		'import { a } from "./helper.ts";',
		'import { run } from "../../packages/internal/core/commands/src/run.js";',
		'export * from "@hobo/p/sub";',
		'const lazy = await import("node:fs");',
	].join("\n"),
	"scripts/ci/helper.ts":
		'export type { X } from "./types.js";\nexport const a = 1;',
	"scripts/ci/types.ts": "export type X = string;",
	"packages/internal/core/commands/package.json": "{}",
	"packages/internal/core/commands/src/run.ts":
		'import "@hobo/core";\nconst t = `import x from "./_generated/index.js"`;',
	"packages/internal/core/kernel/package.json": "{}",
	"packages/other/package.json": "{}",
	"tools/p/package.json": "{}",
});
const entry = ["scripts/ci/entry.mts"];

describe("job-scope", () => {
	it("walks relative imports and the workspace packages they enter or name", () => {
		const reached = reach(entry, tree);
		assert.ok(!("unscoped" in reached));
		assert.deepEqual([...reached.files].sort(), [
			"scripts/ci/entry.mts",
			"scripts/ci/helper.ts",
			"scripts/ci/types.ts",
		]);
		assert.deepEqual([...reached.dirs].sort(), [
			"packages/internal/core/commands",
			"packages/internal/core/kernel",
			"tools/p",
		]);
	});

	it("bounds the release candidate loaders only with their complete fleet fixtures", () => {
		const disk = diskTree();
		const release = [
			"scripts/ci/lanes/release-integration.scope.sh",
			"apps/cli/test/cd-runner-fleet-delivery.test.ts",
			"apps/cli/test/vercel-project.test.ts",
		];
		const provider = disk.workspaces.find(
			(ws) => ws.name === "@hobo/ci-gh-actions",
		);
		assert.ok(provider);
		const fleet = `${provider.dir}/deploy/runner-fleet`;
		const loader = "apps/cli/src/cd-delivery-module.ts";
		const yard = "apps/cli/src/cd-production-yard.ts";
		const unrelated = ["apps/site/src/pages/index.astro"];
		assert.equal(jobScope(unrelated, release, disk).run, false);
		for (const path of [
			loader,
			yard,
			`${fleet}/hobo.delivery.ts`,
			`${fleet}/hosts.json`,
		])
			assert.equal(jobScope([path], release, disk).run, true);
		assert.equal(jobScope(unrelated, release.slice(1), disk).run, true);
		assert.equal(
			jobScope(unrelated, [...release, "apps/cli/test/other.spec.ts"], disk)
				.run,
			true,
		);
		assert.equal(
			jobScope(unrelated, release, {
				...disk,
				isFile: (path) => path !== `${fleet}/hosts.json` && disk.isFile(path),
			}).run,
			true,
		);
		for (const fragment of [
			"release-yard.mjs",
			"owned(path, yard.topologyDigest)",
			"pathToFileURL(path)",
			"import(url.href)",
			"registerHooks({",
		])
			assert.equal(
				jobScope(unrelated, release, {
					...disk,
					read: (path) =>
						path === yard
							? disk
									.read(path)
									?.replace(
										fragment,
										fragment.startsWith("import(")
											? "import(other)"
											: "changed",
									)
							: disk.read(path),
				}).run,
				true,
				fragment,
			);
		for (const expression of ["import(other)", "import(url); import(another)"])
			assert.equal(
				jobScope(unrelated, release, {
					...disk,
					read: (path) =>
						path === loader
							? disk.read(path)?.replace("import(url)", expression)
							: disk.read(path),
				}).run,
				true,
			);
	});

	it("runs for any reached file or package, including dependencies", () => {
		for (const path of [
			"scripts/ci/entry.mts",
			"scripts/ci/types.ts",
			"packages/internal/core/commands/README.md",
			"packages/internal/core/kernel/src/index.ts",
			"tools/p/src/sub.ts",
		])
			assert.equal(jobScope([path], entry, tree).run, true, path);
	});

	it("skips when nothing the entries reach changed", () => {
		const scope = jobScope(
			[
				"docs/a.md",
				"packages/other/src/x.ts",
				"packages/internal/providers/provider-x/src/x.ts",
				"scripts/dev/run-tests.ts",
			],
			entry,
			tree,
		);
		assert.equal(scope.run, false, scope.reason);
	});

	it("uses product inputs for live data changes while keeping shared runner inputs", () => {
		const scope = (path: string) =>
			jobScope([path], entry, tree, { productOnly: true });
		assert.equal(scope(".github/workflows/verification.yml").run, false);
		const provider = ".github/actions/provider-setup/action.yml";
		assert.equal(scope(".github/actions/provider-cache/action.yml").run, false);
		assert.equal(scope(provider).run, false);
		assert.equal(jobScope([provider], entry, tree).run, true);
		assert.equal(
			jobScope(
				[provider, "packages/internal/core/kernel/src/index.ts"],
				entry,
				tree,
				{ productOnly: true },
			).run,
			true,
		);
		const recovery = ".github/actions/ci-deps-recovery/action.yml";
		assert.equal(scope(recovery).run, false);
		assert.equal(jobScope([recovery], entry, tree).run, true);
		assert.equal(scope(".github/actions/deps-layer/action.yml").run, true);
		assert.equal(
			jobScope(
				[recovery, "packages/internal/core/kernel/src/index.ts"],
				entry,
				tree,
				{
					productOnly: true,
				},
			).run,
			true,
		);
		assert.equal(scope(".github/actions/ci-trace/action.yml").run, true);
		assert.equal(scope("packages/internal/core/kernel/src/index.ts").run, true);
	});

	it("runs for workspace-wide, CI, pin and submodule inputs", () => {
		for (const path of [
			"pnpm-lock.yaml",
			"tsconfig.base.json",
			".github/workflows/hobo-ci.yml",
			".github/actions/ci-trace/action.yml",
			"mise.lock",
			".gitmodules",
			"external/ts-autocode",
			"tools/pins/siblings.json",
			"vitest.config.ts",
			"scripts/ci/job-scope.mts",
			"scripts/ci/affected-lanes.mts",
			"scripts/lib/read-stdin.mts",
			"packages/internal/providers/ci/gh-actions/deploy/ci-runner/Dockerfile.base",
			"scripts/ci/runner-preflight.mts",
		])
			assert.equal(jobScope([path], entry, tree).run, true, path);
		assert.equal(jobScope([], entry, tree).run, true, "empty diff");
		assert.equal(
			jobScope(["packages/internal/ci/gone/src/a.ts"], entry, tree).run,
			true,
			"removed package",
		);
	});

	it("distinguishes the hosted publisher and its documentation from the base image", () => {
		const runner =
			"packages/internal/providers/ci/gh-actions/deploy/ci-runner/";
		const providerTree = {
			...tree,
			workspaces: [
				...tree.workspaces,
				{
					dir: "packages/internal/providers/ci/gh-actions",
					name: "@hobo/ci-gh-actions",
					dependencies: [],
				},
			],
		};
		for (const path of ["README.md", "deps/publish-deps.sh"]) {
			assert.equal(
				jobScope([runner + path], entry, providerTree, { productOnly: true })
					.run,
				false,
			);
			assert.equal(jobScope([runner + path], entry, providerTree).run, true);
		}
		assert.equal(
			jobScope([`${runner}Dockerfile.base`], entry, providerTree, {
				productOnly: true,
			}).run,
			true,
		);
	});

	it("runs when the walk cannot follow an import", () => {
		const cases = {
			"computed import()": "const m = await import(`./${name}.js`);",
			"unresolvable relative import": 'import { x } from "./missing.js";',
			"import outside the repository": 'import { x } from "../../../x.js";',
		};
		for (const [label, source] of Object.entries(cases)) {
			const scope = jobScope(
				["docs/a.md"],
				entry,
				memoryTree({ "scripts/ci/entry.mts": source }),
			);
			assert.equal(scope.run, true, label);
		}
		assert.equal(
			jobScope(["docs/a.md"], ["scripts/ci/absent.mts"], tree).run,
			true,
			"missing entry",
		);
	});

	it("scopes the repository's own PR job entries without giving up", () => {
		const fs: Tree = {
			read: (path) => {
				try {
					return readFileSync(path, "utf8");
				} catch {
					return undefined;
				}
			},
			isFile: (path) => {
				try {
					readFileSync(path);
					return true;
				} catch {
					return false;
				}
			},
			workspaces: readWorkspaces(),
		};
		const scopeEntries = (lane: string) => {
			const script = readFileSync(`scripts/ci/lanes/${lane}.scope.sh`, "utf8");
			const match = script.match(
				/\| node --experimental-strip-types --no-warnings scripts\/ci\/job-scope\.mts[^\n]* \\\n((?:\s+\S+ \\\n)*\s+[^\s)]+)\)"/u,
			);
			return (match?.[1] ?? "")
				.split("\\")
				.map((line) => line.trim())
				.filter((line) => line !== "");
		};
		const jobs = ["artifact-trust", "data-live"].map(scopeEntries);
		assert.deepEqual(jobs, [
			[
				"tools/stage-gate/scripts/check-sign-verify.mts",
				"tools/stage-gate/scripts/check-tamper-refuse.mts",
			],
			[
				"scripts/ci/data-live-servers.mts",
				"scripts/dev/ensure-built.mts",
				"vitest.config.ts",
				"packages/internal/data/core/test/conformance.test.ts",
				"packages/internal/data/sqlite/test/conformance.test.ts",
				"packages/internal/data/postgres/test/engine-live.test.ts",
				"packages/internal/data/postgres/test/engine-hardening-live.test.ts",
				"packages/internal/data/postgres/test/native-live.test.ts",
				"packages/internal/data/postgres/test/cross-engine-live.test.ts",
				"packages/internal/economics/broker/test/budget-fleet-postgres.test.ts",
				"packages/internal/data/mongodb/test/live.test.ts",
				"packages/internal/data/mongodb/test/cross-engine-live.test.ts",
				"packages/internal/core/trails/test/data-patterns-e2e.test.ts",
			],
		]);
		const own = [
			"tools/stage-gate/scripts/signed-artifact/publish-install-contract.ts",
			"packages/internal/data/mongodb/src/index.ts",
		];
		const vitestJobs = [1];
		for (const [index, entries] of jobs.entries()) {
			const skip = jobScope(["docs/a.md"], entries, fs);
			assert.equal(skip.run, false, skip.reason);
			assert.equal(jobScope([own[index] ?? ""], entries, fs).run, true);
			assert.equal(
				jobScope(["test/setup/isolate-hobo-home.ts"], entries, fs).run,
				vitestJobs.includes(index),
				"the root vitest setup is an input of the vitest-run jobs only",
			);
		}
	});

	it("imports node builtins only, so it runs before pnpm install", () => {
		const source = readFileSync("scripts/ci/job-scope.mts", "utf8");
		const imports = [...source.matchAll(/^import .* from "([^"]+)";$/gm)].map(
			(match) => match[1],
		);
		const local = [
			"./affected-lanes.mts",
			"../lib/read-stdin.mts",
			"../lib/workspace-packages.mts",
		];
		assert.deepEqual(
			imports.filter(
				(name) => !name?.startsWith("node:") && !local.includes(name ?? ""),
			),
			[],
		);
		for (const path of [
			"scripts/ci/affected-lanes.mts",
			"scripts/lib/read-stdin.mts",
			"scripts/lib/workspace-packages.mts",
		]) {
			const text = readFileSync(path, "utf8");
			for (const match of text.matchAll(/^import .* from "([^"]+)";$/gm))
				assert.ok(match[1]?.startsWith("node:"), `${path}: ${match[1]}`);
		}
	});

	it("prints a GITHUB_OUTPUT line from the CLI", () => {
		const output = execFileSync(
			process.execPath,
			[
				"--experimental-strip-types",
				"--no-warnings",
				"scripts/ci/job-scope.mts",
				"scripts/ci/data-live-servers.mts",
			],
			{
				input: "docs/a.md\n",
				encoding: "utf8",
				stdio: ["pipe", "pipe", "ignore"],
			},
		);
		assert.equal(output, "run=false\n");
	});

	it("runs the signed-artifact contract on a merge group when its base is unavailable", () => {
		const lane = loadLanes("scripts/ci/lanes").find(
			(entry) => entry.id === "artifact-trust",
		);
		assert.ok(lane);
		assert.ok(lane.events.includes("merge_group"));
		const output = execFileSync(
			"bash",
			["scripts/ci/lanes/artifact-trust.scope.sh"],
			{
				encoding: "utf8",
				env: {
					...process.env,
					EVENT_NAME: "merge_group",
					CI_BASE: "",
					ROUTE_ATTESTED: "",
				},
			},
		);
		assert.match(output, /no diff base; running the check/u);
	});
});
