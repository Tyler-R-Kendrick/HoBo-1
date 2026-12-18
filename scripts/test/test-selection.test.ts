import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
	broadScope,
	lifecycleOf,
	nestedPackages,
	opaqueFiles,
	scopedPrerequisites,
	testStepEnvironment,
	unitSteps,
	watchSteps,
	withBinaryReaders,
	withScriptTestBuilds,
} from "../dev/run-changed-tests.mts";
import {
	type Change,
	describeSelection,
	distCounterpart,
	inDefaultRun,
	parseVitestScript,
	planTestSelection,
	type SelectionInput,
	type SelectionWorkspace,
} from "../dev/test-selection.mts";

describe("subprocess test selection", () => {
	it("follows source imports to built URL and joined-path readers only in the affected workspace", () => {
		const entry = "apps/a/src/bin/hobo.ts";
		const sources = new Map([
			[
				"apps/a/test/url.test.ts",
				'new URL("../dist/bin/hobo.js", import.meta.url)',
			],
			["apps/a/test/join.test.ts", 'join(root, "dist", "bin", "hobo.js")'],
			[
				"apps/a/test/source.test.ts",
				'new URL("../src/bin/hobo.ts", import.meta.url)',
			],
			[
				"apps/b/test/url.test.ts",
				'new URL("../dist/bin/hobo.js", import.meta.url)',
			],
			[
				"apps/a/test/mcp.test.ts",
				'new URL("../dist/bin/hobo-mcp.js", import.meta.url)',
			],
		]);
		const select = withBinaryReaders(
			(roots) => {
				assert.ok(roots.includes(entry));
				return { files: [entry, "apps/a/test/import.test.ts"], opaque: [] };
			},
			[entry, "apps/b/src/bin/hobo.ts"],
			(path) => sources.get(path) ?? "",
		);
		assert.deepEqual(
			select([...sources.keys()], ["apps/a/src/loader.ts"]).files,
			[
				"apps/a/test/import.test.ts",
				"apps/a/test/url.test.ts",
				"apps/a/test/join.test.ts",
				"apps/a/test/source.test.ts",
			],
		);
	});
	it("keeps direct and opaque entrypoints covered without selecting readers on unrelated edits", () => {
		const entry = "apps/a/src/bin/hobo.ts";
		const tests = ["apps/a/test/child.test.ts"];
		const select = withBinaryReaders(
			() => ({ files: [], opaque: [entry] }),
			[entry],
			() => "dist/bin/hobo.js",
		);
		assert.deepEqual(select(tests, [entry]).files, tests);
		assert.deepEqual(select(tests, ["apps/a/src/helper.ts"]).files, tests);
		assert.deepEqual(select(tests, ["apps/b/src/helper.ts"]).files, []);
	});
});

const lib: SelectionWorkspace = {
	dir: "packages/internal/core/lib",
	name: "@t/lib",
	testScript: "vitest run --config ../../../vitest.config.ts",
	hasDist: true,
};
const app: SelectionWorkspace = {
	dir: "apps/app",
	name: "@t/app",
	testScript: "vitest run test/ --exclude '**/*.integration.test.ts'",
	hasDist: true,
};
const custom: SelectionWorkspace = {
	dir: "packages/internal/core/custom",
	name: "@t/custom",
	testScript: "node --test test/*.test.ts",
	hasDist: false,
};
const rootWorkspace: SelectionWorkspace = {
	dir: ".",
	name: "root",
	testScript: undefined,
	hasDist: false,
};

const TESTS = [
	"packages/internal/core/lib/test/a.test.ts",
	"packages/internal/core/lib/test/b.test.ts",
	"apps/app/test/uses-lib.test.ts",
	"apps/app/test/slow.integration.test.ts",
	"packages/internal/core/custom/test/c.test.ts",
	"scripts/test/tool.test.ts",
];

function input(
	changes: Change[],
	graph: Record<string, readonly string[]> = {},
	overrides: Partial<SelectionInput> = {},
): SelectionInput {
	return {
		changes,
		workspaces: [lib, app, custom, rootWorkspace],
		testFiles: TESTS,
		runnerOf: (file) => (file.startsWith("scripts/") ? "node-test" : "vitest"),
		exists: (path) => path.includes("/dist/"),
		affected: (tests, changed) => {
			const hit = new Set(changed.flatMap((change) => graph[change] ?? []));
			return { files: tests.filter((test) => hit.has(test)), opaque: [] };
		},
		mentioning: () => [],
		...overrides,
	};
}

const modified = (path: string): Change => ({ path, kind: "modified" });

describe("test selection", () => {
	it("builds the workspace dependencies of selected script tests", () => {
		const plan = planTestSelection(
			input([modified("scripts/test/tool.test.ts")]),
		);
		let observed: readonly string[] = [];
		const result = withScriptTestBuilds(
			plan,
			[lib, app, rootWorkspace],
			(files) => {
				observed = [...files];
				return ["@t/app", "@t/lib", "@t/app"];
			},
		);
		assert.deepEqual(observed, ["scripts/test/tool.test.ts"]);
		assert.equal(result.mode, "selected");
		if (result.mode !== "selected") return;
		assert.deepEqual(result.build, ["apps/app", "packages/internal/core/lib"]);
		assert.throws(
			() => withScriptTestBuilds(plan, [rootWorkspace], () => ["@t/missing"]),
			/unknown workspace @t\/missing/u,
		);
	});

	it("preserves the Node proxy opt-in through test selection and Turbo", () => {
		const env = testStepEnvironment({
			NODE_OPTIONS: "--require bad-loader",
			NODE_USE_ENV_PROXY: "1",
		});
		const turbo = JSON.parse(
			readFileSync(new URL("../../turbo.json", import.meta.url), "utf8"),
		) as { globalPassThroughEnv: string[] };
		assert.equal(env.NODE_OPTIONS, "");
		assert.equal(env.NODE_USE_ENV_PROXY, "1");
		assert.ok(turbo.globalPassThroughEnv.includes("NODE_USE_ENV_PROXY"));
	});
	it("runs selected tests without the invoking Git hook's repository and index", () => {
		const env = testStepEnvironment({
			GIT_DIR: "/outer/.git",
			GIT_WORK_TREE: "/outer",
			GIT_INDEX_FILE: "/outer/index",
			GIT_CONFIG_COUNT: "1",
			GIT_CONFIG_KEY_0: "user.name",
			GIT_CONFIG_VALUE_0: "test",
			NODE_OPTIONS: "--require bad-loader",
		});
		assert.equal(env.GIT_DIR, undefined);
		assert.equal(env.GIT_WORK_TREE, undefined);
		assert.equal(env.GIT_INDEX_FILE, undefined);
		assert.equal(env.GIT_CONFIG_COUNT, "1");
		assert.equal(env.GIT_CONFIG_KEY_0, "user.name");
		assert.equal(env.NODE_OPTIONS, "");
	});
	it("selects only the tests whose import graph reaches the change, across packages through dist", () => {
		const plan = planTestSelection(
			input([modified("packages/internal/core/lib/src/sum.ts")], {
				"packages/internal/core/lib/src/sum.ts": [
					"packages/internal/core/lib/test/a.test.ts",
				],
				"packages/internal/core/lib/dist/sum.js": [
					"apps/app/test/uses-lib.test.ts",
				],
			}),
		);
		assert.equal(plan.mode, "selected");
		if (plan.mode !== "selected") return;
		assert.deepEqual(
			plan.units.map((unit) => [unit.workspace, unit.files, unit.whole]),
			[
				["packages/internal/core/lib", ["test/a.test.ts"], false],
				["apps/app", ["test/uses-lib.test.ts"], false],
			],
		);
		assert.deepEqual(plan.build, ["apps/app", "packages/internal/core/lib"]);
	});

	it("never selects a file the package's own test script leaves out", () => {
		const plan = planTestSelection(
			input([modified("apps/app/src/x.ts")], {
				"apps/app/src/x.ts": [
					"apps/app/test/uses-lib.test.ts",
					"apps/app/test/slow.integration.test.ts",
				],
			}),
		);
		assert.equal(plan.mode, "selected");
		if (plan.mode !== "selected") return;
		assert.deepEqual(plan.units[0]?.files, ["test/uses-lib.test.ts"]);
	});

	it("runs the dedicated config once and retains tests that import its shared suite list", () => {
		const config = "vitest.release-integration.config.ts";
		const list = "test/support/releases.ts";
		const dedicated = "test/slow.integration.test.ts";
		const ordinary = "test/uses-lib.test.ts";
		const workspace = {
			...app,
			ownConfigs: new Map([[config, [dedicated]]]),
			ownedConfigInputs: new Map([
				[config, [config]],
				[list, [config]],
			]),
		};
		const plan = planTestSelection(
			input(
				[modified(`apps/app/${config}`), modified(`apps/app/${list}`)],
				{ [`apps/app/${list}`]: [`apps/app/${ordinary}`] },
				{ workspaces: [workspace, rootWorkspace] },
			),
		);
		assert.equal(plan.mode, "selected");
		if (plan.mode !== "selected") return;
		assert.deepEqual(
			plan.units.map(({ files, whole, config }) => ({ files, whole, config })),
			[
				{ files: [ordinary], whole: false, config: undefined },
				{ files: [dedicated], whole: false, config },
			],
		);
	});

	it("runs a whole suite when a non-code input of the workspace changes", () => {
		const plan = planTestSelection(
			input([modified("packages/internal/core/lib/data-models/record.cue")]),
		);
		assert.equal(plan.mode, "selected");
		if (plan.mode !== "selected") return;
		assert.equal(plan.units[0]?.whole, true);
		assert.match(plan.units[0]?.reasons[0] ?? "", /workspace input/u);
	});

	it("runs a whole suite when a vitest config or setup file changes", () => {
		for (const path of [
			"packages/internal/core/lib/vitest.config.ts",
			"packages/internal/core/lib/test/setup/env.ts",
			"packages/internal/core/lib/package.json",
		]) {
			const plan = planTestSelection(input([modified(path)]));
			assert.equal(plan.mode, "selected", path);
			if (plan.mode !== "selected") continue;
			assert.equal(plan.units[0]?.whole, true, path);
		}
	});

	it("hands dependents a package-level edge when the package has no build output", () => {
		let seen: readonly string[] = [];
		planTestSelection(
			input(
				[modified("packages/internal/core/lib/src/new-file.ts")],
				{},
				{
					workspaces: [{ ...lib, hasDist: false }, app, custom, rootWorkspace],
					exists: () => false,
					affected: (_tests, changes) => {
						seen = changes;
						return { files: [], opaque: [] };
					},
				},
			),
		);
		assert.ok(seen.includes("npm:@t/lib"));
	});

	it("treats a deleted source file as a whole-suite change for its package", () => {
		const plan = planTestSelection(
			input([
				{ path: "packages/internal/core/lib/src/gone.ts", kind: "deleted" },
			]),
		);
		assert.equal(plan.mode, "selected");
		if (plan.mode !== "selected") return;
		assert.equal(plan.units[0]?.workspace, "packages/internal/core/lib");
		assert.equal(plan.units[0]?.whole, true);
	});

	it("falls back to every affected workspace for repository-wide inputs", () => {
		for (const path of [
			"pnpm-lock.yaml",
			"vitest.config.ts",
			"tsconfig.base.json",
		]) {
			const plan = planTestSelection(input([modified(path)]));
			assert.equal(plan.mode, "all", path);
		}
	});

	it("runs a package whole when its test script is not a plain vitest run", () => {
		const plan = planTestSelection(
			input([modified("packages/internal/core/custom/src/x.ts")], {
				"packages/internal/core/custom/src/x.ts": [
					"packages/internal/core/custom/test/c.test.ts",
				],
			}),
		);
		assert.equal(plan.mode, "selected");
		if (plan.mode !== "selected") return;
		assert.equal(plan.units[0]?.whole, true);
	});

	it("selects root node:test files that mention a changed non-code file", () => {
		const plan = planTestSelection(
			input(
				[modified(".github/workflows/ci.yml")],
				{},
				{
					mentioning: (path) =>
						path.endsWith("ci.yml") ? ["scripts/test/tool.test.ts"] : [],
				},
			),
		);
		assert.equal(plan.mode, "selected");
		if (plan.mode !== "selected") return;
		assert.deepEqual(
			plan.units.map((unit) => [unit.workspace, unit.runner, unit.files]),
			[[".", "node-test", ["scripts/test/tool.test.ts"]]],
		);
	});

	it("selects nothing for documentation-only changes", () => {
		const plan = planTestSelection(
			input([
				modified("packages/internal/core/lib/README.md"),
				modified("docs/x.md"),
			]),
		);
		assert.equal(plan.mode, "none");
	});

	it("runs a package whole when its pretest or posttest would be skipped by a subset run", () => {
		const plan = planTestSelection(
			input(
				[modified("packages/internal/core/lib/src/sum.ts")],
				{
					"packages/internal/core/lib/src/sum.ts": [
						"packages/internal/core/lib/test/a.test.ts",
					],
				},
				{
					workspaces: [
						{ ...lib, lifecycle: "it has a posttest script" },
						rootWorkspace,
					],
				},
			),
		);
		assert.equal(plan.mode, "selected");
		if (plan.mode !== "selected") return;
		assert.equal(plan.units[0]?.whole, true);
		assert.match(plan.units[0]?.reasons[0] ?? "", /posttest/u);
	});

	it("runs a package whole when a file its Vitest config imports changes", () => {
		const plan = planTestSelection(
			input(
				[modified("packages/internal/core/lib/test/support/lists.ts")],
				{},
				{
					workspaces: [
						{ ...lib, configInputs: ["test/support/lists.ts"] },
						rootWorkspace,
					],
				},
			),
		);
		assert.equal(plan.mode, "selected");
		if (plan.mode !== "selected") return;
		assert.equal(plan.units[0]?.whole, true);
	});

	it("selects a test Sovra could not fully resolve whenever its own workspace changes", () => {
		const opaque = (changed: string) =>
			planTestSelection(
				input(
					[modified(changed)],
					{},
					{
						affected: () => ({
							files: [],
							opaque: [
								"packages/internal/core/lib/test/b.test.ts",
								"packages/internal/core/lib/src/loader.ts",
							],
						}),
					},
				),
			);
		const plan = opaque("packages/internal/core/lib/src/sum.ts");
		assert.equal(plan.mode, "selected");
		if (plan.mode !== "selected") return;
		assert.deepEqual(plan.units[0]?.files, ["test/b.test.ts"]);
		assert.equal(opaque("apps/app/src/x.ts").mode, "none");
	});

	it("selects root tests that name a changed document by its path", () => {
		const asked: string[] = [];
		planTestSelection(
			input(
				[modified("packages/internal/core/lib/README.md")],
				{},
				{
					mentioning: (path) => {
						asked.push(path);
						return [];
					},
				},
			),
		);
		assert.deepEqual(asked, ["packages/internal/core/lib/README.md"]);
	});

	it("skips tests inside a nested package that is not a workspace member instead of running them under the root config", () => {
		const nested = "examples/site/app/test/page.test.tsx";
		const plan = planTestSelection(
			input(
				[modified("scripts/release/tool.mts"), modified(nested)],
				{},
				{
					testFiles: [...TESTS, nested],
					nestedPackages: ["examples/site/app"],
					affected: () => ({
						files: ["scripts/test/tool.test.ts"],
						opaque: [nested],
					}),
				},
			),
		);
		assert.equal(plan.mode, "selected");
		if (plan.mode !== "selected") return;
		assert.deepEqual(
			plan.units.map((unit) => [unit.workspace, unit.files]),
			[[".", ["scripts/test/tool.test.ts"]]],
		);
		assert.deepEqual(plan.skipped, [nested]);
		assert.match(
			describeSelection(plan),
			/skip {3}examples\/site\/app\/test\/page\.test\.tsx/u,
		);
	});

	it("always runs a changed test file", () => {
		const plan = planTestSelection(
			input([modified("packages/internal/core/lib/test/b.test.ts")]),
		);
		assert.equal(plan.mode, "selected");
		if (plan.mode !== "selected") return;
		assert.deepEqual(plan.units[0]?.files, ["test/b.test.ts"]);
	});
});

describe("vitest script parsing", () => {
	it("keeps flags, drops positional filters and the build prelude", () => {
		assert.deepEqual(
			parseVitestScript(
				"pnpm run build && tsc --noEmit -p tsconfig.test.json && vitest run test/ --exclude '**/*.integration.test.ts' --no-isolate",
			),
			{
				prelude: ["tsc --noEmit -p tsconfig.test.json"],
				filters: ["test/"],
				flags: ["--exclude", "**/*.integration.test.ts", "--no-isolate"],
				excludes: ["**/*.integration.test.ts"],
			},
		);
	});

	it("refuses scripts it cannot reproduce faithfully", () => {
		for (const script of [
			undefined,
			"vitest run; echo done",
			"vitest run | tee out",
			"vitest run && node after.mjs",
			"node --test",
		])
			assert.equal(parseVitestScript(script), undefined, String(script));
	});

	it("applies the script's filters and exclusions to candidate files", () => {
		const command = parseVitestScript(
			"vitest run test/ --exclude '**/*.integration.test.ts'",
		);
		assert.ok(command);
		assert.equal(inDefaultRun("test/a.test.ts", command), true);
		assert.equal(inDefaultRun("test/a.integration.test.ts", command), false);
		assert.equal(inDefaultRun("contracts/a.test.ts", command), false);
	});

	it("maps a source file to its build output", () => {
		assert.equal(
			distCounterpart("packages/internal/core/lib/src/deep/x.ts", lib),
			"packages/internal/core/lib/dist/deep/x.js",
		);
		assert.equal(
			distCounterpart("packages/internal/core/lib/src/x.mts", lib),
			"packages/internal/core/lib/dist/x.mjs",
		);
		assert.equal(
			distCounterpart("packages/internal/core/lib/test/x.ts", lib),
			undefined,
		);
	});
});

describe("selected unit commands", () => {
	const subset = {
		workspace: "apps/app",
		runner: "vitest" as const,
		files: ["test/uses-lib.test.ts"],
		whole: false,
		reasons: ["import graph"],
	};

	it("registers the repository TypeScript loader for selected Node tests", () => {
		const file = "scripts/test/runner-routing.test.ts";
		const [step] = unitSteps(
			{ ...subset, workspace: ".", runner: "node-test", files: [file] },
			[],
		);
		assert.deepEqual(step?.args, [
			"--import",
			"./scripts/lib/ts-loader.mts",
			"--test",
			file,
		]);
	});

	it("runs only the selected files with the package's own flags", () => {
		const steps = unitSteps(subset, [app]);
		assert.equal(steps.length, 1);
		assert.match(
			steps[0]?.label ?? "",
			/^pnpm --dir apps\/app exec vitest run --passWithNoTests --exclude \*\*\/\*\.integration\.test\.ts test\/uses-lib\.test\.ts$/u,
		);
	});

	it("passes the no-tests option only once when the package already declares it", () => {
		const declared = {
			...app,
			testScript: "vitest run test/ --passWithNoTests",
		};
		for (const steps of [
			unitSteps(subset, [declared]),
			watchSteps(subset, [declared]),
		]) {
			assert.ok(steps);
			assert.equal(
				steps.at(-1)?.args.filter((arg) => arg === "--passWithNoTests").length,
				1,
			);
		}
	});

	it("watches the package's own test run so Vitest's graph picks reruns", () => {
		assert.deepEqual(
			watchSteps(subset, [app])?.map((step) => step.label),
			[
				"pnpm --dir apps/app exec vitest watch --passWithNoTests --exclude **/*.integration.test.ts test/",
			],
		);
		assert.deepEqual(
			watchSteps(subset, [
				{ ...app, lifecycle: "it has a posttest script" },
			])?.map((step) => step.label)[0],
			"pnpm --dir apps/app run --if-present pretest",
		);
		assert.equal(
			watchSteps({ ...subset, workspace: ".", runner: "node-test" }, [app]),
			undefined,
		);
	});
});

describe("selection inputs from the repository", () => {
	it("runs every declared build and typecheck prerequisite before a selected suite", () => {
		const first =
			"node --experimental-strip-types ../../scripts/dev/ensure-built.mts";
		for (const compiler of ["tsc", "tsrs"]) {
			assert.equal(
				scopedPrerequisites(
					first + ` && ${compiler} --noEmit -p tsconfig.http-tests.json`,
				),
				true,
			);
		}
		assert.equal(
			scopedPrerequisites(first + " && tsrs -p tsconfig.json"),
			false,
		);
		assert.equal(scopedPrerequisites(first + " && node release.mjs"), false);
		const unit = {
			workspace: "apps/app",
			runner: "vitest",
			files: ["test/a.test.ts"],
			whole: false,
			reasons: [],
		} as const;
		const workspace = {
			dir: "apps/app",
			name: "app",
			testScript: "vitest run",
			hasDist: true,
			runPretest: true,
		};
		for (const selected of [
			unit,
			{ ...unit, config: "vitest.unit.config.ts" },
		]) {
			const steps = unitSteps(selected, [workspace]);
			assert.equal(steps[0]?.label, "pnpm --dir apps/app run pretest");
			assert.ok(steps[1]?.args.includes("test/a.test.ts"));
			assert.match(
				watchSteps(selected, [workspace])?.[0]?.label ?? "",
				/pretest$/u,
			);
		}
	});
	it("keeps the ensure-built pretest narrow and widens any other lifecycle script", () => {
		assert.equal(
			lifecycleOf({
				pretest:
					"node --experimental-strip-types ../../scripts/dev/ensure-built.mts",
			}),
			undefined,
		);
		assert.match(
			lifecycleOf({ pretest: "pnpm run fetch:bin" }) ?? "",
			/pretest/u,
		);
		assert.match(
			lifecycleOf({ posttest: "node cleanup.mjs" }) ?? "",
			/posttest/u,
		);
	});

	it("lists tracked package manifests outside the workspace as nested packages", () => {
		assert.deepEqual(
			nestedPackages(
				[
					"package.json",
					"apps/app/package.json",
					"examples/site/app/package.json",
					"external/vendor/package.json",
					"packages/internal/core/lib/node_modules/dep/package.json",
				],
				[app, lib, rootWorkspace],
			),
			["examples/site/app"],
		);
	});

	it("reads Sovra errors into the files whose imports it could not see, ignoring Node builtins", () => {
		assert.deepEqual(
			opaqueFiles([
				"[packages/internal/core/lib/test/a.test.ts]\nCannot find module 'node:fs'",
				"[packages/internal/core/lib/test/b.test.ts]\nCannot find module '@prisma/client'",
				"\n  x Import call must not have dynamic template literals\n     ,-[apps/app/test/c.test.ts:298:9]\n 298 | await import(`${x}`)",
			]),
			["apps/app/test/c.test.ts", "packages/internal/core/lib/test/b.test.ts"],
		);
	});

	it("sweeps every workspace only when broad runs are allowed, otherwise the changed ones", () => {
		const changes = [
			modified("pnpm-lock.yaml"),
			modified("apps/app/package.json"),
		];
		const workspaces = [lib, app, rootWorkspace];
		assert.deepEqual(broadScope(changes, workspaces, {}), [
			"--filter=./apps/app",
		]);
		assert.deepEqual(broadScope(changes, workspaces, { CI: "true" }), [
			"--affected",
		]);
		assert.deepEqual(
			broadScope(changes, workspaces, { HOBO_ALLOW_BROAD_TESTS: "1" }),
			["--affected"],
		);
		assert.deepEqual(
			broadScope([modified("pnpm-lock.yaml")], workspaces, {}),
			[],
		);
	});
});
