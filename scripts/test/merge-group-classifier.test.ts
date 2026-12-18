import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import type { ReadRootFile } from "../ci/affected-lanes.mts";
import { GIT_LOCATION_VARIABLES } from "../ci/local-attest.mts";
import {
	type ChangedFiles,
	classifyFromGit,
	classifyMergeGroup,
	MAX_TESTED_BASE_DRIFT,
	type MergeGroupFacts,
	type MergeGroupPath,
	ROOT_NODE,
	type WorkspaceGraph,
	workspaceGraph,
} from "../ci/merge-group-classifier.mts";

for (const name of GIT_LOCATION_VARIABLES) delete process.env[name];

const CORE = "packages/internal/core/kernel";
const BASE_LIB = "packages/internal/core/fixture-base";
const STORE = "packages/internal/data/fixture-store";
const APP = "packages/internal/ui/fixture-app";
const EDGE = "packages/internal/runtime/fixture-edge";
const BOTH = "packages/internal/ui/fixture-both";
const TOOL = "packages/internal/ci/fixture-tool";

type DependencyFixture = Readonly<Record<string, readonly string[]>>;

const DEPENDENCIES = {
	[CORE]: [],
	[BASE_LIB]: [],
	[STORE]: [BASE_LIB],
	[APP]: [STORE],
	[EDGE]: [BASE_LIB, CORE],
	[TOOL]: [],
	site: [APP],
} satisfies DependencyFixture;

function fixtureGraph(
	dependencies: DependencyFixture = DEPENDENCIES,
): WorkspaceGraph {
	const dirs = Object.keys(dependencies).sort(
		(left, right) => right.length - left.length,
	);
	return {
		exists: (path) => dirs.some((dir) => path === `${dir}/package.json`),
		packageOf: (path) => dirs.find((dir) => path.startsWith(`${dir}/`)),
		dependents: (dir) =>
			Object.entries(dependencies)
				.filter(([, deps]) => deps.includes(dir))
				.map(([dependent]) => dependent),
	};
}

const files = (...paths: string[]): ChangedFiles => ({
	paths,
	complete: true,
});

function classify(
	group: readonly string[],
	drift: readonly string[],
	over: Partial<MergeGroupFacts> = {},
): MergeGroupPath {
	return classifyMergeGroup({
		group: files(...group),
		drift: files(...drift),
		driftCommits: drift.length,
		graph: fixtureGraph(),
		...over,
	});
}

function assertFull(path: MergeGroupPath, rule: string): string {
	assert.equal(path.path, "full", JSON.stringify(path));
	assert.equal(path.path === "full" ? path.rule : "", rule, path.reason);
	return path.reason;
}

const rootFiles =
	(files: Readonly<Record<string, readonly [string, string]>>): ReadRootFile =>
	(path, side) =>
		files[path]?.[side === "base" ? 0 : 1];

describe("the merge-group classifier's fast path", () => {
	it("takes the fast path when main since the tested base touched unrelated packages", () => {
		const path = classify([`${TOOL}/src/index.ts`], [`${APP}/src/view.ts`]);
		assert.equal(path.path, "fast", path.reason);
	});

	it("takes the fast path when the pull request was tested on the group's own base", () => {
		const path = classify([`${CORE}/src/index.ts`], [], { driftCommits: 0 });
		assert.deepEqual(path, {
			path: "fast",
			reason:
				"nothing changed between the tested base and the merge group's base",
		});
	});

	it("keeps siblings that share only a dependency apart", () => {
		assert.equal(
			classify([`${STORE}/src/a.ts`], [`${EDGE}/src/b.ts`]).path,
			"fast",
		);
		assert.equal(
			classify([`${APP}/src/a.ts`], [`${EDGE}/src/b.ts`]).path,
			"fast",
		);
	});

	it("ignores documentation outside packages on both sides", () => {
		assert.equal(
			classify(
				["docs/ci/performance.md", `${TOOL}/README.md`],
				["docs/ci/performance.md", "README.md", "LICENSE"],
			).path,
			"fast",
		);
		assert.equal(
			classify([".github/pull_request_template.md"], [`${APP}/src/a.ts`]).path,
			"fast",
		);
	});

	it("does not treat root-only changes on both sides of unrelated code as dependent", () => {
		assert.equal(classify(["docs/a.md"], [`${APP}/src/a.ts`]).path, "fast");
	});

	it("accepts drift up to the limit and a scripts-only root manifest change", () => {
		assert.equal(
			classify([`${TOOL}/src/a.ts`], [`${APP}/src/a.ts`], {
				driftCommits: MAX_TESTED_BASE_DRIFT,
			}).path,
			"fast",
		);
		const scriptsOnly = rootFiles({
			"package.json": [
				'{"name":"hobo","scripts":{"a":"x"}}',
				'{"name":"hobo","scripts":{"a":"y"}}',
			],
		});
		assert.equal(
			classify([`${TOOL}/src/a.ts`], ["package.json"], {
				driftRootFile: scriptsOnly,
			}).path,
			"fast",
		);
	});

	it("is a pure function of its facts, whatever the order or repetition of paths", () => {
		const first = classify(
			[`${TOOL}/src/a.ts`, `${TOOL}/src/b.ts`],
			[`${APP}/src/a.ts`, `${STORE}/src/a.ts`],
		);
		const second = classify(
			[`${TOOL}/src/b.ts`, ` ${TOOL}/src/a.ts `, `${TOOL}/src/b.ts`, ""],
			[`${STORE}/src/a.ts`, `${APP}/src/a.ts`],
			{ driftCommits: 2 },
		);
		assert.deepEqual(first, second);
	});
});

describe("the merge-group classifier's full re-run", () => {
	it("re-runs everything when the group changes a shared input", () => {
		for (const shared of [
			"pnpm-lock.yaml",
			"package.json",
			"pnpm-workspace.yaml",
			"turbo.json",
			"tsconfig.base.json",
			"tsconfig.json",
			"biome.json",
			".npmrc",
			".node-version",
			"mise.toml",
			"mise.lock",
			".pnpmfile.cjs",
			"patches/some-package.patch",
			"vendor/lib/index.js",
			"external/ts-autocode",
			".gitmodules",
			"tools/pins/siblings.json",
			".github/workflows/hobo-ci.yml",
			".github/actions/route-runner/action.yml",
			".github/CODEOWNERS",
			".hobo/ci.json",
		]) {
			const reason = assertFull(
				classify([`${TOOL}/src/a.ts`, shared], []),
				"shared-input",
			);
			assert.equal(reason, `the group changes ${shared}`);
		}
	});

	it("re-runs everything when the tested base is too far behind", () => {
		const reason = assertFull(
			classify([`${TOOL}/src/a.ts`], [`${APP}/src/a.ts`], {
				driftCommits: MAX_TESTED_BASE_DRIFT + 1,
			}),
			"tested-base-drift",
		);
		assert.match(reason, /31 commits behind/u);
		for (const driftCommits of [-1, Number.NaN, 1.5])
			assertFull(
				classify([`${TOOL}/src/a.ts`], [], { driftCommits }),
				"tested-base-drift",
			);
	});

	it("re-runs everything when either diff may be cut short", () => {
		for (const over of [
			{ group: { paths: [`${TOOL}/src/a.ts`], complete: false } },
			{ drift: { paths: [], complete: false } },
		])
			assertFull(classify([`${TOOL}/src/a.ts`], [], over), "incomplete-diff");
	});

	it("re-runs everything when main changed a package the group's packages depend on", () => {
		const reason = assertFull(
			classify([`${APP}/src/a.ts`], [`${BASE_LIB}/src/index.ts`]),
			"dependency-overlap",
		);
		assert.match(reason, new RegExp(APP, "u"));
		assertFull(
			classify([`${BASE_LIB}/src/index.ts`], [`${APP}/src/a.ts`]),
			"dependency-overlap",
		);
	});

	it("re-runs everything when one package depends on both changes", () => {
		const reason = assertFull(
			classify([`${STORE}/src/a.ts`], [`${EDGE}/src/b.ts`], {
				graph: fixtureGraph({ ...DEPENDENCIES, [BOTH]: [STORE, EDGE] }),
			}),
			"dependency-overlap",
		);
		assert.match(reason, new RegExp(BOTH, "u"));
		assert.doesNotMatch(reason, new RegExp(`${APP}|${TOOL}`, "u"));
	});

	it("re-runs everything when both sides change the same package or root code", () => {
		assertFull(
			classify([`${TOOL}/src/a.ts`], [`${TOOL}/test/b.test.ts`]),
			"dependency-overlap",
		);
		const reason = assertFull(
			classify(["scripts/ci/a.mts"], ["scripts/lib/b.mts"]),
			"dependency-overlap",
		);
		assert.match(reason, new RegExp(ROOT_NODE, "u"));
	});

	it("re-runs everything when root code and package code change on opposite sides", () => {
		for (const [group, drift] of [
			[["scripts/ci/example.mts"], [`${APP}/src/a.ts`]],
			[[`${APP}/src/a.ts`], ["test/example.test.ts"]],
			[["test/cli-docs.test.ts"], [`${APP}/src/verbs.ts`]],
			[[`${STORE}/src/a.ts`], ["scripts/ensure-built.mts"]],
			[[`${STORE}/src/a.ts`], ["vitest.config.ts"]],
		] as const) {
			const reason = assertFull(classify(group, drift), "dependency-overlap");
			assert.match(reason, /root code/u);
		}
	});

	it("reruns when the group changes a package manifest and main has moved", () => {
		const reason = assertFull(
			classify([`${APP}/package.json`], [`${TOOL}/src/a.ts`]),
			"dependency-overlap",
		);
		assert.match(reason, /package\.json/u);
		assert.equal(
			classify([`${APP}/package.json`], [], { driftCommits: 0 }).path,
			"fast",
		);
	});

	it("follows site and other workspace members outside the package lanes", () => {
		assertFull(
			classify(["site/src/page.astro"], [`${STORE}/src/a.ts`]),
			"dependency-overlap",
		);
	});

	it("re-runs everything when main changed a workspace-wide input", () => {
		for (const wide of [
			"pnpm-lock.yaml",
			"tsconfig.base.json",
			"pnpm-workspace.yaml",
			"external/ts-autocode",
			".gitmodules",
			"tools/pins/siblings.json",
			"patches/a.patch",
			"mise.lock",
		])
			assertFull(
				classify([`${TOOL}/src/a.ts`], [wide]),
				"workspace-wide-drift",
			);
		const dependencies = rootFiles({
			"package.json": [
				'{"name":"hobo","devDependencies":{"a":"1"}}',
				'{"name":"hobo","devDependencies":{"a":"2"}}',
			],
		});
		assertFull(
			classify([`${TOOL}/src/a.ts`], ["package.json"], {
				driftRootFile: dependencies,
			}),
			"workspace-wide-drift",
		);
		assertFull(
			classify([`${TOOL}/src/a.ts`], ["package.json"]),
			"workspace-wide-drift",
		);
	});

	it("scopes a lockfile beside package changes to those packages", () => {
		assert.equal(
			classify([`${TOOL}/src/a.ts`], ["pnpm-lock.yaml", `${APP}/package.json`])
				.path,
			"fast",
		);
		assertFull(
			classify(
				[`${STORE}/src/a.ts`],
				["pnpm-lock.yaml", `${APP}/package.json`],
			),
			"dependency-overlap",
		);
	});

	it("reaches the packages a turbo.json task change names", () => {
		const turbo = rootFiles({
			"turbo.json": [
				'{"tasks":{"build":{}}}',
				'{"tasks":{"build":{},"@hobo/core#build":{"outputs":["dist/**"]}}}',
			],
		});
		assertFull(
			classify([`${EDGE}/src/a.ts`], ["turbo.json"], { driftRootFile: turbo }),
			"dependency-overlap",
		);
		assert.equal(
			classify([`${TOOL}/src/a.ts`], ["turbo.json"], { driftRootFile: turbo })
				.path,
			"fast",
		);
	});

	it("re-runs everything when the group's own change is workspace-wide", () => {
		assertFull(
			classify(["packages/internal/core/fixture-gone/src/a.ts"], []),
			"workspace-wide-group",
		);
		assertFull(classify([], []), "workspace-wide-group");
	});
});

describe("the workspace graph and the git entry point", () => {
	function workspace(): string {
		const root = mkdtempSync(join(tmpdir(), "hobo-merge-group-graph-"));
		const write = (path: string, text: string) => {
			mkdirSync(dirname(join(root, path)), { recursive: true });
			writeFileSync(join(root, path), text);
		};
		write(
			"pnpm-workspace.yaml",
			'packages:\n  - "site"\n  - "packages/internal/core/*"\n  - "packages/internal/data/*"\n  - "packages/internal/ci/*"\n',
		);
		write("package.json", '{"name":"root","private":true}\n');
		write(
			`${BASE_LIB}/package.json`,
			'{"name":"@fixture/base","version":"0.0.0"}\n',
		);
		write(
			`${STORE}/package.json`,
			'{"name":"@fixture/store","dependencies":{"@fixture/base":"workspace:*","left-pad":"1.0.0"}}\n',
		);
		write(
			`${TOOL}/package.json`,
			'{"name":"@fixture/tool","devDependencies":{"@fixture/tool":"workspace:*"}}\n',
		);
		write(
			"site/package.json",
			'{"name":"site","peerDependencies":{"@fixture/store":"*"}}\n',
		);
		return root;
	}

	it("reads dependents from every workspace manifest, workspace packages only", () => {
		const root = workspace();
		try {
			const graph = workspaceGraph(root);
			assert.deepEqual(graph.dependents(BASE_LIB), [STORE]);
			assert.deepEqual(graph.dependents(STORE), ["site"]);
			assert.deepEqual(graph.dependents(TOOL), []);
			assert.equal(graph.packageOf(`${STORE}/src/a.ts`), STORE);
			assert.equal(graph.packageOf("site/src/page.astro"), "site");
			assert.equal(graph.packageOf("scripts/a.mts"), undefined);
			assert.equal(graph.exists(`${STORE}/package.json`), true);
			assert.equal(
				classifyMergeGroup({
					group: files("site/src/page.astro"),
					drift: files(`${BASE_LIB}/src/index.ts`),
					driftCommits: 1,
					graph,
				}).path,
				"full",
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("classifies real commits the way the route job classifies their diffs", () => {
		const root = workspace();
		try {
			const git = (...args: string[]) =>
				execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
			const commit = (path: string, message: string) => {
				mkdirSync(dirname(join(root, path)), { recursive: true });
				writeFileSync(join(root, path), `${message}\n`);
				git("add", "-A");
				git("commit", "-q", "-m", message);
				return git("rev-parse", "HEAD");
			};
			git("init", "-q", "--initial-branch=main");
			git("config", "user.email", "ci@example.invalid");
			git("config", "user.name", "ci");
			git("add", "-A");
			git("commit", "-q", "-m", "workspace");
			const tested = git("rev-parse", "HEAD");
			commit(`${TOOL}/src/a.ts`, "main changes the tool");
			const base = git("rev-parse", "HEAD");
			const unrelated = commit(`${STORE}/src/a.ts`, "the group changes store");
			assert.equal(
				classifyFromGit({ tested, base, head: unrelated }, root).path,
				"fast",
			);
			git("reset", "-q", "--hard", base);
			const overlapping = commit(
				`${TOOL}/src/b.ts`,
				"the group changes the tool too",
			);
			assertFull(
				classifyFromGit({ tested, base, head: overlapping }, root),
				"dependency-overlap",
			);
			assertFull(
				classifyFromGit({ tested: unrelated, base, head: overlapping }, root),
				"tested-base-drift",
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
