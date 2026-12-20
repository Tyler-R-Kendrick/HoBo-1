import assert from "node:assert/strict";
import { afterAll, beforeAll, test, vi } from "vitest";

beforeAll(() => {
	vi.stubEnv("HOBO_TURBO_CONCURRENCY", "");
});

afterAll(() => {
	vi.unstubAllEnvs();
});

import { existsSync } from "node:fs";
import { findCaseCollisions } from "../scripts/checks/case-collisions.js";
import {
	type Check,
	namesTsAutocode,
	selectRelevantChecks,
} from "../scripts/dev/relevant-check-policy.js";

const workspaceExistsCache = new Map<string, boolean>();

function cachedWorkspacePackageExists(workspace: string): boolean {
	const cached = workspaceExistsCache.get(workspace);
	if (cached !== undefined) return cached;
	const exists = existsSync(`${workspace}/package.json`);
	workspaceExistsCache.set(workspace, exists);
	return exists;
}

function plan(files: string[], overrides = {}) {
	return selectRelevantChecks({
		files,
		base: "origin/main",
		workspacePackageExists: cachedWorkspacePackageExists,
		...overrides,
	});
}

function isAllPackageTurbo(check: Check) {
	return (
		check.command === "pnpm" &&
		check.args.join(" ") ===
			"exec turbo run build typecheck test --filter=[HEAD^...HEAD] --concurrency=100%"
	);
}

function isGlobalUnit(check: Check) {
	return check.command === "pnpm" && check.args.join(" ") === "run test:unit";
}

function isGlobalContract(check: Check) {
	return (
		check.command === "pnpm" && check.args.join(" ") === "run test:contract"
	);
}

function isGlobalContractConsumer(check: Check) {
	return (
		check.command === "pnpm" &&
		check.args.join(" ") === "run test:contract:consumer"
	);
}

function isGlobalContractProvider(check: Check) {
	return (
		check.command === "pnpm" &&
		check.args.join(" ") === "run test:contract:provider"
	);
}

function isSelectedTests(check: Check) {
	return (
		check.command === "pnpm" &&
		check.args[0] === "run" &&
		check.args[1] === "test:changed"
	);
}

function selectsWorkspaceTests(
	result: { checks: Check[]; workspaces: string[] },
	workspace: string,
) {
	return (
		result.workspaces.includes(workspace) && result.checks.some(isSelectedTests)
	);
}

function isScriptsLane(check: Check) {
	return (
		check.command === "pnpm" && check.args.join(" ") === "run test:scripts"
	);
}

test("pr_gate_validation leaves workspace and scripts lanes to dedicated jobs; pr_gate_plan runs none", () => {
	const files = [
		"packages/internal/ci/core/src/index.ts",
		"scripts/example.ts",
	];
	const normal = plan(files);
	const external = plan(files, { workspaceTestsCoveredExternally: true });
	assert.ok(normal.checks.some(isSelectedTests));
	assert.ok(normal.checks.some(isScriptsLane));
	assert.ok(!external.checks.some(isSelectedTests));
	assert.ok(!external.checks.some(isScriptsLane));
	assert.deepEqual(external.workspaces, normal.workspaces);
	assert.deepEqual(
		external.checks,
		normal.checks.filter(
			(check) => !isSelectedTests(check) && !isScriptsLane(check),
		),
	);
});

test("a change to scripts, root tests or .github selects the scripts lane once", () => {
	for (const file of [
		"scripts/ci/route-runner.mts",
		"scripts/test/route-runner.test.ts",
		"test/actions-policy.test.ts",
		".github/workflows/hobo-ci.yml",
		".github/actions/route-runner/action.yml",
	]) {
		const { checks } = plan([file]);
		assert.equal(checks.filter(isScriptsLane).length, 1, file);
	}
});

test("the scripts lane is not selected for other paths, a staged commit, or CI", () => {
	for (const file of [
		"packages/internal/ci/core/src/index.ts",
		"docs/ci/performance.md",
		"scriptsx/example.ts",
		"testing/example.ts",
	])
		assert.ok(!plan([file]).checks.some(isScriptsLane), file);
	assert.ok(
		!plan(["scripts/example.ts"], { staged: true }).checks.some(isScriptsLane),
	);
	assert.ok(
		!plan(["scripts/example.ts"], {
			workspaceTestsCoveredExternally: true,
		}).checks.some(isScriptsLane),
	);
});

test("promotion treats manual CI fixture edits as typechecked harness changes", () => {
	const files = [
		"scripts/test/ci-lanes.test.ts",
		"scripts/test/draft-pull-request-workflows.test.ts",
		"packages/internal/providers/cloud/aws-yard/test/aws-budget-emulator.test.ts",
		"packages/internal/economics/pricing/README.md",
	];
	const fullRoot = (check: Check) => check.args.join(" ") === "run test:root";
	const typecheck = (check: Check) => check.args.includes("typecheck:root");
	const promotion = { promotion: true, workspaceTestsCoveredExternally: true };
	for (const harness of [
		"test/actions-policy.test.ts",
		"scripts/ci/workflow.mts",
		"scripts/ci/ci-lanes.mts",
		"scripts/ci/lane-checkpoints.mts",
		"scripts/ci/validation-pool.mts",
	]) {
		const checked = plan([...files, harness], promotion).checks;
		assert.ok(!checked.some(fullRoot), harness);
		assert.ok(checked.some(typecheck), harness);
		assert.ok(plan([harness]).checks.some(fullRoot), harness);
		assert.ok(
			plan(
				[harness, "test/iac-alchemy-integration.test.ts"],
				promotion,
			).checks.some(fullRoot),
		);
	}
	const candidate = plan(files, promotion).checks;
	assert.equal(candidate.some(fullRoot), false);
	assert.equal(candidate.some(typecheck), true);
	assert.ok(candidate.some(standardsCheck));
	assert.ok(plan(files).checks.some(fullRoot));
	for (const input of [
		"scripts/dev/run-tests.ts",
		"scripts/test/product-boundary.test.ts",
		"test/iac-alchemy-integration.test.ts",
		"turbo.json",
	]) {
		assert.ok(plan([...files, input], promotion).checks.some(fullRoot), input);
	}
});

function standardsCheck(check: Check) {
	return (
		check.command === "pnpm" &&
		check.args[0] === "run" &&
		check.args[1] === "standards:check"
	);
}

function lintCheck(check: Check) {
	return (
		check.command === "pnpm" &&
		check.args[0] === "run" &&
		check.args[1] === "lint:all"
	);
}

function konsistentCheck(check: Check) {
	return check.command === "pnpm" && check.args.join(" ") === "run konsistent";
}

test("root script-only package changes do not select all-package Turbo", () => {
	const { checks } = plan(["package.json"], {
		rootPackageJsonScriptsOnlyChanged: true,
	});

	assert.equal(checks.some(isAllPackageTurbo), false);
	assert.equal(
		checks.some((check) => check.args.join(" ") === "run test:root"),
		true,
	);
});

test("lockfile importer-only changes do not select all-package Turbo", () => {
	const { checks } = plan(["pnpm-lock.yaml"]);

	assert.equal(checks.some(isAllPackageTurbo), false);
	assert.equal(
		checks.some((check) => check.args.join(" ") === "run install:check"),
		true,
	);
});

test("--build still selects all-package Turbo", () => {
	const { checks } = plan(["docs/development/agent-tooling.md"], {
		includeBuild: true,
	});

	assert.equal(checks.some(isAllPackageTurbo), true);
});

test("root dependency and task-graph config changes do not select all-package Turbo by default", () => {
	const dependencyPlan = plan(["package.json"], {
		rootPackageJsonScriptsOnlyChanged: false,
	});
	const configPlan = plan(["turbo.json"], {
		rootPackageJsonScriptsOnlyChanged: true,
	});

	assert.equal(dependencyPlan.checks.some(isAllPackageTurbo), false);
	assert.equal(configPlan.checks.some(isAllPackageTurbo), false);
	assert.equal(
		dependencyPlan.checks.some(
			(check) => check.args.join(" ") === "run install:check",
		),
		true,
	);
	assert.equal(
		configPlan.checks.some(
			(check) => check.args.join(" ") === "run install:check",
		),
		true,
	);
});

test("worktree relevant checks pass standards base without staged mode", () => {
	const { checks } = plan(["scripts/dev/run-relevant-checks.ts"]);
	const check = checks.find(standardsCheck);

	assert.ok(check);
	assert.equal(check.args.includes("--staged"), false);
	assert.equal(check.args.includes("--base=origin/main"), true);
});

test("staged relevant checks pass staged mode to standards", () => {
	const { checks } = plan(["scripts/dev/run-relevant-checks.ts"], {
		staged: true,
	});
	const check = checks.find(standardsCheck);

	assert.ok(check);
	assert.equal(check.args.includes("--staged"), true);
	assert.equal(check.args.includes("--base=origin/main"), true);
});

test("all changed scopes select the shared source policy with the correct snapshot", () => {
	for (const files of [
		["packages/internal/core/commands/src/index.ts"],
		["docs/usage.md"],
	]) {
		const committed = plan(files).checks.find(
			(check) => check.args[1] === "source:guard",
		);
		const staged = plan(files, { staged: true }).checks.find(
			(check) => check.args[1] === "source:guard",
		);
		assert.deepEqual(committed?.args, [
			"run",
			"source:guard",
			"--",
			"--base=origin/main",
		]);
		assert.deepEqual(staged?.args, ["run", "source:guard", "--", "--staged"]);
	}
});

test("source changes select one lint lane", () => {
	const { checks } = plan(["packages/internal/core/kernel/src/index.ts"]);

	assert.equal(checks.filter(lintCheck).length, 1);
});

test("Biome config changes select the lint lane", () => {
	const { checks } = plan(["biome.json"]);

	assert.equal(checks.some(lintCheck), true);
});

test("source changes select the lint lane", () => {
	const { checks } = plan(["packages/internal/core/kernel/src/index.ts"]);
	const check = checks.find(lintCheck);

	assert.ok(check);
	assert.equal(check.args.includes("--base=origin/main"), true);
	assert.equal(check.args.includes("--staged"), false);
});

test("automation changes select the lint lane", () => {
	const { checks } = plan(["scripts/dev/run-relevant-checks.ts"]);

	assert.equal(checks.some(lintCheck), true);
});

test("oxlint config changes select the lint lane", () => {
	const { checks } = plan(["oxlint.config.ts"]);

	assert.equal(checks.some(lintCheck), true);
});

test("vendored anti-slop plugin changes select the lint lane", () => {
	const { checks } = plan(["tools/oxlint/anti-slop/index.ts"]);

	assert.equal(checks.some(lintCheck), true);
});

test("staged source changes pass --staged to the lint lane", () => {
	const { checks } = plan(["packages/internal/core/kernel/src/index.ts"], {
		staged: true,
	});
	const check = checks.find(lintCheck);

	assert.ok(check);
	assert.equal(check.args.includes("--staged"), true);
	assert.equal(check.args.includes("--base=origin/main"), false);
});

test("docs-only changes do not select the lint lane", () => {
	const { checks } = plan(["docs/development/agent-tooling.md"]);

	assert.equal(checks.some(lintCheck), false);
});

test("docs-only changes select the technical standards check", () => {
	const { checks } = plan(["docs/development/agent-tooling.md"]);

	assert.equal(checks.some(standardsCheck), true);
});

test("source changes select the konsistent structural lane", () => {
	const { checks } = plan(["packages/internal/core/kernel/src/index.ts"]);

	assert.equal(checks.some(konsistentCheck), true);
});

test("konsistent.json changes select the konsistent structural lane", () => {
	const { checks } = plan(["konsistent.json"]);

	assert.equal(checks.some(konsistentCheck), true);
});

test("docs-only changes do not select the konsistent structural lane", () => {
	const { checks } = plan(["docs/development/agent-tooling.md"]);

	assert.equal(checks.some(konsistentCheck), false);
});

test("move-only package files can be excluded from workspace tests", () => {
	const { checks, workspaces } = plan(
		["packages/example/example-proof/src/index.ts"],
		{
			workspacePackageExists: (workspace: string) =>
				workspace === "packages/example/example-proof",
			workspaceTestFiles: [],
		},
	);

	assert.deepEqual(workspaces, []);
	assert.equal(
		checks.some((check) =>
			check.args.includes("./packages/example/example-proof"),
		),
		false,
	);
});

test("package Pact changes stay on workspace tests instead of selecting global contract sweep", () => {
	const { checks } = plan([
		"packages/internal/economics/broker/contracts/pacts/broker_receipt_integrity.pact.json",
	]);

	assert.equal(checks.some(isGlobalContract), false);
	assert.equal(checks.some(isSelectedTests), true);
});

test("shared Pact changes do not select global contract sweeps by default", () => {
	const { checks } = plan(["tests/pacts/runtime-provider.pact.json"]);

	assert.equal(checks.some(isGlobalContract), false);
	assert.equal(checks.some(isGlobalContractConsumer), false);
	assert.equal(checks.some(isGlobalContractProvider), false);
});

test("shared Pact final validation can opt into broad contract sweeps", () => {
	const { checks } = plan(["tests/pacts/runtime-provider.pact.json"], {
		includeBroadSweeps: true,
	});

	assert.equal(checks.some(isGlobalContract), false);
	assert.equal(checks.some(isGlobalContractConsumer), true);
	assert.equal(checks.some(isGlobalContractProvider), true);
});

test("root schema changes do not select broad contract sweeps by default", () => {
	const { checks } = plan(["contracts/runtime/runtime.proto"]);

	assert.equal(
		checks.some((check) => check.args.join(" ") === "run test:schema"),
		true,
	);
	assert.equal(checks.some(isGlobalContractConsumer), false);
	assert.equal(checks.some(isGlobalContractProvider), false);
});

test("root schema final validation can opt into broad contract sweeps", () => {
	const { checks } = plan(["contracts/runtime/runtime.proto"], {
		includeBroadSweeps: true,
	});

	assert.equal(
		checks.some((check) => check.args.join(" ") === "run test:schema"),
		true,
	);
	assert.equal(checks.some(isGlobalContractConsumer), true);
	assert.equal(checks.some(isGlobalContractProvider), true);
});

test("oversized workspace selections batch into one selection run instead of a global unit sweep", () => {
	const files = Array.from({ length: 520 }, (_, index) => {
		const slug = `very-long-package-name-${index.toString().padStart(4, "0")}-with-contract-fixtures-and-tests`;
		return `packages/internal/core/${slug}/test/package.test.ts`;
	});
	const { checks, workspaces } = plan(files, {
		workspacePackageExists: () => true,
	});
	const workspaceTestChecks = checks.filter(isSelectedTests);

	assert.equal(workspaces.length, 520);
	assert.equal(checks.some(isGlobalUnit), false);
	assert.equal(workspaceTestChecks.length, 1);
	assert.deepEqual(workspaceTestChecks[0]?.args, [
		"run",
		"test:changed",
		"--",
		"--base=origin/main",
	]);
});

test("package tests are delegated to import-graph test selection", () => {
	const result = plan(["packages/internal/economics/broker/src/index.ts"]);

	assert.equal(
		selectsWorkspaceTests(result, "packages/internal/economics/broker"),
		true,
	);
});

test("a workspace's Vitest config change runs that workspace's tests", () => {
	const result = plan(["packages/internal/cd/core/vitest.config.ts"]);

	assert.equal(
		selectsWorkspaceTests(result, "packages/internal/cd/core"),
		true,
	);
});

test("case-collision helper reports tracked paths that differ only by case", () => {
	assert.deepEqual(
		findCaseCollisions([
			"docs/ARCHITECTURE.md",
			"docs/architecture.md",
			"src/ok.ts",
		]),
		[["docs/architecture.md", "docs/ARCHITECTURE.md"]],
	);
	assert.deepEqual(
		findCaseCollisions(["docs/architecture.md", "src/ok.ts"]),
		[],
	);
});

function architectureGuardCheck(check: Check) {
	return (
		check.command === "pnpm" &&
		check.args[0] === "run" &&
		check.args[1] === "architecture:guard"
	);
}

test("bindle manifest changes select bounded property oracles", () => {
	const { checks, workspaces } = plan(
		["packages/internal/core/bindles/src/manifest/manifest.ts"],
		{ workspacePackageExists: () => true },
	);

	assert.deepEqual(workspaces, ["packages/internal/core/bindles"]);
	assert.equal(
		checks.some((check) => check.args.join(" ") === "run test:property"),
		true,
	);
});

test("fuzz package changes rely on workspace tests instead of a second property lane", () => {
	const { checks, workspaces } = plan(["tools/fuzz/src/model.ts"], {
		workspacePackageExists: () => true,
	});

	assert.deepEqual(workspaces, ["tools/fuzz"]);
	assert.equal(
		selectsWorkspaceTests({ checks, workspaces }, "tools/fuzz"),
		true,
	);
	assert.equal(
		checks.some((check) => check.args.join(" ") === "run test:property"),
		false,
	);
});

test("public entry points select their owning workspace at every depth", () => {
	const { workspaces } = plan([
		"packages/sdk/adapters/hono/index.ts",
		"packages/core/index.ts",
		"packages/engine/policy/cedar/index.ts",
		"packages/platform-sdk/providers/aws/index.ts",
	]);
	assert.deepEqual([...workspaces].sort(), [
		"packages/core",
		"packages/engine",
		"packages/platform-sdk",
		"packages/sdk",
	]);
});

test("production package source changes select architecture guard and workspace tests", () => {
	const { checks, workspaces } = plan(
		["packages/internal/core/kernel/src/index.ts"],
		{
			workspacePackageExists: () => true,
		},
	);

	assert.deepEqual(workspaces, ["packages/internal/core/kernel"]);
	assert.equal(checks.some(architectureGuardCheck), true);
	assert.equal(
		selectsWorkspaceTests(
			{ checks, workspaces },
			"packages/internal/core/kernel",
		),
		true,
	);
});

test("staged changes select tests from the staged tree", () => {
	for (const file of [
		"apps/relay/test/example.test.ts",
		"packages/internal/core/commands/test/example.test.ts",
		"packages/internal/economics/broker/test/example.test.ts",
	]) {
		const { checks } = plan([file], {
			staged: true,
			workspacePackageExists: () => true,
		});
		const selection = checks.filter(isSelectedTests);
		assert.equal(selection.length, 1, file);
		assert.deepEqual(selection[0]?.args.slice(2), ["--", "--staged"], file);
	}
});

test("examples package source changes select architecture guard and workspace tests", () => {
	const { checks, workspaces } = plan(["examples/hello-bindle/src/main.ts"], {
		workspacePackageExists: () => true,
	});

	assert.deepEqual(workspaces, ["examples/hello-bindle"]);
	assert.equal(checks.some(architectureGuardCheck), true);
	assert.equal(
		selectsWorkspaceTests({ checks, workspaces }, "examples/hello-bindle"),
		true,
	);
});

test("try-site app definitions select their workspace tests", () => {
	const { workspaces, checks } = plan(
		["examples/try-site/apps/hello-world/app.ts"],
		{
			workspacePackageExists: () => true,
		},
	);

	assert.deepEqual(workspaces, ["examples/try-site"]);
	assert.equal(
		selectsWorkspaceTests({ checks, workspaces }, "examples/try-site"),
		true,
	);
});

test("site source changes select its workspace tests and typecheck", () => {
	const { checks, workspaces } = plan(
		["apps/site/src/lib/examples/controller.ts"],
		{
			workspacePackageExists: () => true,
		},
	);

	assert.deepEqual(workspaces, ["apps/site"]);
	assert.equal(checks.some(architectureGuardCheck), true);
	assert.equal(
		selectsWorkspaceTests({ checks, workspaces }, "apps/site"),
		true,
	);
	assert.equal(
		checks.some(
			(check) =>
				check.command === "pnpm" &&
				check.args.join(" ") ===
					"exec turbo run typecheck --filter=./apps/site --output-logs=new-only --concurrency=100%",
		),
		true,
	);
});

test("production package schema changes select workspace tests instead of root schema lane", () => {
	const { checks, workspaces } = plan(
		["packages/internal/core/kernel/data-models/core.proto"],
		{ workspacePackageExists: () => true },
	);

	assert.deepEqual(workspaces, ["packages/internal/core/kernel"]);
	assert.equal(
		checks.some((check) => check.args.join(" ") === "run test:schema"),
		false,
	);
	assert.equal(
		selectsWorkspaceTests(
			{ checks, workspaces },
			"packages/internal/core/kernel",
		),
		true,
	);
});

test("root script and test changes select the root typecheck lane", () => {
	const { checks } = plan(["scripts/dev/run-relevant-checks.ts"]);

	assert.equal(
		checks.some(
			(check) =>
				check.command === "pnpm" &&
				check.args.join(" ") ===
					"exec turbo run typecheck:root --output-logs=new-only --concurrency=100%",
		),
		true,
	);
});

const typechecksSkills = (checks: readonly Check[]) =>
	checks.some(
		(check) =>
			check.command === "pnpm" &&
			check.args.join(" ") === "run typecheck:skills",
	);

test("skill TypeScript and its shared inputs select the skills typecheck", () => {
	assert.equal(
		typechecksSkills(
			plan([".agents/skills/verify-outbox-lease/models/view.mts"]).checks,
		),
		true,
	);
	assert.equal(typechecksSkills(plan(["vitest.config.ts"]).checks), true);
	assert.equal(
		typechecksSkills(
			plan([".agents/skills/verify-outbox-lease/VERIFY.md"]).checks,
		),
		false,
	);
});

test("nested production category packages resolve to their own workspace", () => {
	const workspace = "packages/internal/runtime/local";
	const { checks, workspaces } = plan([`${workspace}/src/host.ts`], {
		workspacePackageExists: (candidate: string) => candidate === workspace,
	});

	assert.deepEqual(workspaces, [workspace]);
	assert.equal(selectsWorkspaceTests({ checks, workspaces }, workspace), true);
});

function isBehaviorLane(check: Check) {
	return (
		check.command === "pnpm" && check.args.join(" ") === "run test:behavior"
	);
}

test("editing a feature file trips the behavior lane", () => {
	const { checks } = plan(["test/features/cd-fleet.feature"]);
	assert.ok(checks.some(isBehaviorLane));
});

test("editing a step definition trips the behavior lane", () => {
	const { checks } = plan(["test/features/steps/steps.ts"]);
	assert.ok(checks.some(isBehaviorLane));
});

test("the behavior lane builds its dependencies first, serially", () => {
	const { checks } = plan(["test/features/cucumber.yaml"]);
	assert.ok(checks.some(isBehaviorLane));
	const build = checks.find(
		(check) =>
			check.args.join(" ").startsWith("exec turbo run build") &&
			check.args.includes("--filter=@hobo/testing-conformance^..."),
	);
	assert.equal(build?.serial, true);
});

test("the behavior lane also builds what the root step definitions import", () => {
	// cucumber.yaml loads every features/steps/**/*.ts file on every run, and
	// those steps import @hobo/conformance and the CD conformance kit from source,
	// whose own dependencies resolve through dist/.
	const { checks } = plan(["test/features/cucumber.yaml"]);
	const build = checks.find(
		(check) =>
			check.args.join(" ").startsWith("exec turbo run build") &&
			check.args.includes("--filter=@hobo/testing-conformance^..."),
	);
	assert.ok(build?.args.includes("--filter=@hobo/testing-conformance^..."));
	assert.ok(
		build?.args.includes("--filter=@hobo/example-cd-conformance-kit^..."),
	);
	assert.ok(build?.args.includes("--filter=@hobo/fleet-authority..."));
});

test("pattern-catalog starter Gherkin is fixture data, not the repo behavior lane", () => {
	const { checks } = plan([
		"packages/internal/core/patterns/patterns/starter/cli/todo/project/features/visual.feature",
	]);
	assert.equal(checks.some(isBehaviorLane), false);
});

test("OptimizeXP evidence features use their own gate, not the root behavior lane", () => {
	const { checks } = plan([
		"packages/internal/core/commands/.optimizexp/features/new-project/new-project.feature",
	]);
	assert.equal(checks.some(isBehaviorLane), false);
	assert.ok(
		checks.some((check) => check.args.join(" ") === "run optimizexp:check"),
	);
});

test("promotion runs product behavior checks and leaves manual harness checks out", () => {
	const files = [
		".agents/skills/verify-ci-impact-gate/tests/model-mutations.mts",
		".github/workflows/hobo-ci.yml",
		"scripts/ci/state-machine-scope.mts",
		"test/features/ci-parity/README.md",
		"test/features/cucumber.yaml",
	];
	const local = plan(files).checks;
	const promotion = selectRelevantChecks({
		files,
		base: "HEAD",
		promotion: true,
	}).checks;
	const isHarness = (check: Check) =>
		check.args.some((arg) =>
			/merge-group-gate\.test|state-machine-scope\.test|test:ci-parity|ci:parity-scorecard:check/u.test(
				arg,
			),
		);
	assert.ok(local.some(isHarness));
	assert.ok(typechecksSkills(local));
	assert.ok(!typechecksSkills(promotion));
	assert.ok(local.some((check) => check.args.includes("test:scripts")));
	assert.ok(!promotion.some((check) => check.args.includes("test:scripts")));
	assert.ok(!promotion.some(isHarness));
	assert.ok(!promotion.some((check) => check.args.includes("actions:lint")));
	assert.ok(promotion.some((check) => check.args.includes("test:behavior")));
});

test("editing test/features/cucumber.yaml trips the behavior lane", () => {
	const { checks } = plan(["test/features/cucumber.yaml"]);
	assert.ok(checks.some(isBehaviorLane));
});

test("unrelated docs edits do not trip the behavior lane", () => {
	const { checks } = plan(["docs/reference/glossary.md"]);
	assert.ok(!checks.some(isBehaviorLane));
});

function isParityScorecardCheck(check: Check) {
	return (
		check.command === "pnpm" &&
		check.args.join(" ") === "run ci:parity-scorecard:check"
	);
}

function behaviorBuild(checks: readonly Check[]) {
	return checks.find(
		(check) =>
			check.args.join(" ").startsWith("exec turbo run build") &&
			check.args.includes("--filter=@hobo/testing-conformance^..."),
	);
}

test("the behavior lane builds what the parity gauntlet's steps import", () => {
	const build = behaviorBuild(plan(["test/features/cucumber.yaml"]).checks);
	for (const filter of [
		"--filter=@hobo/cli^...",
		"--filter=@hobo/ci-gh-actions^...",
	])
		assert.ok(build?.args.includes(filter), filter);
});

test("a stale parity scorecard fails a gate", () => {
	for (const file of [
		"docs/ci/parity-scorecard.md",
		"test/features/ci-parity/cases.json",
		"test/features/ci-parity/routing.feature",
		"scripts/ci/parity-scorecard.mts",
		"packages/internal/ci/core/src/runner-order/answer.ts",
		"packages/internal/providers/ci/gh-actions/src/relay-answer/answerer.ts",
		"packages/internal/providers/ci/gh-actions/test/support/github-simulator/index.ts",
		"apps/cli/src/ci-route.ts",
	]) {
		const { checks } = plan([file]);
		assert.ok(checks.some(isParityScorecardCheck), file);
		assert.equal(behaviorBuild(checks)?.serial, true, file);
	}
});

test("edits away from the CI packages leave the parity scorecard alone", () => {
	for (const file of [
		"docs/reference/glossary.md",
		"apps/cli/src/deploy.ts",
		"packages/internal/ci/core/README.md",
	])
		assert.equal(plan([file]).checks.some(isParityScorecardCheck), false, file);
});

function isOptimizexpLane(check: Check) {
	return (
		check.command === "pnpm" && check.args.join(" ") === "run optimizexp:check"
	);
}

test("global .optimizexp changes select the optimizexp drift lane", () => {
	const { checks, scopes } = plan([".optimizexp/personas/developer.md"]);
	assert.ok(checks.some(isOptimizexpLane));
	assert.ok(scopes.includes("optimizexp"));
});

test("project-local persona/feature changes select the optimizexp drift lane", () => {
	const { checks } = plan([
		"packages/internal/core/commands/.optimizexp/features/new-project/README.md",
	]);
	assert.ok(checks.some(isOptimizexpLane));
});

test("skill harness changes select the optimizexp drift lane", () => {
	for (const file of [
		".agents/skills/optimizexp/harness/generate-persona.mts",
		".claude/skills/optimizexp/harness/generate-persona.mts",
	]) {
		assert.ok(plan([file]).checks.some(isOptimizexpLane), file);
	}
});

test("consensus state and SDLC integration select the optimizexp gate", () => {
	for (const file of [
		".optimizexp/runs/run-1/consensus/review-1/state.json",
		".agents/skills/sdlc/references/finish.md",
		".claude/skills/sdlc/SKILL.md",
	]) {
		assert.ok(plan([file]).checks.some(isOptimizexpLane), file);
	}
});

test("OptimizeXP skill edits select the byte-identical mirror gate", () => {
	for (const file of [
		".agents/skills/optimizexp/references/design-council.md",
		".claude/skills/optimizexp/workflows/cross-agent/consensus-loop.mts",
	]) {
		const { checks } = plan([file]);
		assert.ok(
			checks.some(
				(check) =>
					check.command === "pnpm" &&
					check.args.join(" ") === "run skills:mirror-check",
			),
			file,
		);
	}
});

test("any skill-tree edit selects the byte-identical mirror gate", () => {
	const { checks } = plan([".agents/skills/install-anti-slop/SKILL.md"]);

	assert.ok(
		checks.some(
			(check) =>
				check.command === "pnpm" &&
				check.args.join(" ") === "run skills:mirror-check",
		),
	);
});

test("agent-plugin changes select the Agent Plugins 1.0.0 gate", () => {
	for (const file of [
		"apps/agent-plugin/plugin.json",
		"apps/agent-plugin/mcp.json",
		"apps/agent-plugin/skills/hobo-setup/SKILL.md",
		"apps/agent-plugin/skills/hobo-setup/references/agent-tooling.md",
		"tools/agent-plugins/schemas/1.0.0/plugin.schema.json",
		"tools/agent-plugins/schemas/1.0.0/MANIFEST.sha256",
		"scripts/agent/check-plugin.ts",
		"scripts/lib/nbgv-release-version.mts",
		"tools/agent-skills/src/index.ts",
		"apps/ci/src/hand-off-audit.ts",
		"apps/cli/src/bin/hobo-mcp.ts",
		"tools/agent-plugins/schemas/1.0.0/mcp.schema.json",
		"docs/development/agent-tooling.md",
		"version.json",
		".agents/skills/hobo-setup/SKILL.md",
		".agents/skills/hobo-setup/references/agent-tooling.md",
		".agents/skills/hobo-deploy/SKILL.md",
	]) {
		assert.ok(
			plan([file]).checks.some(
				(check) =>
					check.command === "pnpm" &&
					check.args.join(" ") === "run agent-plugin:check",
			),
			file,
		);
	}
});

test("main CI skips the relevant-mode plugin check covered by the attestation step", () => {
	const { checks } = plan(["apps/agent-plugin/plugin.json"], {
		pluginCheckCoveredExternally: true,
	});
	assert.ok(
		!checks.some(
			(check) =>
				check.command === "pnpm" &&
				check.args.join(" ") === "run agent-plugin:check",
		),
	);
});

test("unrelated docs, config, or skill edits do not select the Agent Plugins gate", () => {
	for (const file of [
		"docs/reference/glossary.md",
		"packages/internal/core/kernel/version.json",
		".agents/skills/install-anti-slop/SKILL.md",
		".agents/skills/hobo-setupx/SKILL.md",
	]) {
		assert.ok(
			!plan([file]).checks.some(
				(check) =>
					check.command === "pnpm" &&
					check.args.join(" ") === "run agent-plugin:check",
			),
			file,
		);
	}
});

test("promotion reuses the same job's CLI build and still exercises the bundle", () => {
	const files = ["apps/cli/src/compose.ts"];
	const options = {
		promotion: true,
		pluginCheckCoveredExternally: true,
		workspaceTestsCoveredExternally: true,
	};
	for (const built of [false, true]) {
		const { checks } = plan(files, { ...options, pluginBuildCompleted: built });
		assert.equal(
			checks.some((c) => c.args.includes("--filter=./apps/cli")),
			!built,
		);
		assert.equal(
			checks.filter((c) => c.args.includes("test/agent-plugin-bundle.test.ts"))
				.length,
			1,
		);
	}
});

test("bundle-input changes select the plugin bundle build and smoke test", () => {
	for (const file of [
		"apps/agent-plugin/src/bitwarden-sdk-napi.mts",
		"scripts/agent/build-plugin.mts",
	]) {
		const { checks } = plan([file], { staged: true });
		const buildLane = checks.find(
			(check) =>
				check.command === "pnpm" &&
				check.args.join(" ").includes("turbo") &&
				check.args.join(" ").includes("./apps/cli"),
		);
		const smokeLane = checks.find((check) =>
			check.args.join(" ").endsWith("test/agent-plugin-bundle.test.ts"),
		);
		assert.ok(buildLane, `${file}: build lane`);
		assert.equal(buildLane?.serial, true, `${file}: build serial`);
		assert.ok(smokeLane, `${file}: smoke lane`);
		assert.equal(smokeLane?.serial, true, `${file}: smoke serial`);
	}
});

test("plugin bundle test still runs when apps/cli co-changes", () => {
	const { checks } = plan(
		["apps/cli/src/foo.ts", "apps/agent-plugin/src/bitwarden-sdk-napi.mts"],
		{ staged: true },
	);
	assert.ok(
		checks.some((check) =>
			check.args.join(" ").endsWith("test/agent-plugin-bundle.test.ts"),
		),
	);
});

test("the plugin bundle test file rides the changed-test selection instead of a second lane", () => {
	const { checks } = plan(["apps/cli/test/agent-plugin-bundle.test.ts"], {
		staged: true,
	});
	const bundleLanes = checks.filter((check) =>
		check.args.join(" ").includes("agent-plugin-bundle"),
	);
	assert.equal(bundleLanes.length, 0);
	assert.equal(checks.filter(isSelectedTests).length, 1);
});

const isAntiSlopDriftTest = (check: {
	command: string;
	args: readonly string[];
}) =>
	check.command === "node" &&
	check.args.join(" ") === "--test scripts/test/anti-slop-vendor.test.ts";

test("an edit to any vendored anti-slop copy selects its manifest drift test", () => {
	for (const file of [
		"tools/oxlint/anti-slop/rules/no-runtime-typeof.ts",
		"tools/oxlint/anti-slop/MANIFEST.sha256",
		".claude/skills/install-anti-slop/assets/anti-slop/index.ts",
		".agents/skills/install-anti-slop/assets/anti-slop/LICENSE",
		"scripts/test/anti-slop-vendor.test.ts",
	]) {
		assert.ok(plan([file]).checks.some(isAntiSlopDriftTest), file);
	}
});

test("unrelated changes do not select the anti-slop drift test", () => {
	for (const file of [
		"packages/internal/core/kernel/src/index.ts",
		".agents/skills/install-anti-slop/SKILL.md",
	]) {
		assert.ok(!plan([file]).checks.some(isAntiSlopDriftTest), file);
	}
});

const isBetterleaksMainScanTest = (check: {
	command: string;
	args: readonly string[];
}) =>
	check.command === "node" &&
	check.args.join(" ") === "--test scripts/test/betterleaks-main-scan.test.ts";

test("a main-gate betterleaks hang-contract edit selects its regression test", () => {
	for (const file of [
		"scripts/ci/betterleaks-main-scan.mts",
		"scripts/test/betterleaks-main-scan.test.ts",
		".github/workflows/hobo-ci.yml",
	]) {
		assert.ok(plan([file]).checks.some(isBetterleaksMainScanTest), file);
	}
});

const isRunnerSpendGuard = (check: {
	command: string;
	args: readonly string[];
}) =>
	check.command === "node" &&
	check.args.includes("scripts/test/runner-integrations-enabled.test.ts");

test("a routing policy or router edit selects the enabled-integration and prepaid-spend guard", () => {
	for (const file of [
		".hobo/ci.json",
		"scripts/ci/route-runner.mts",
		"scripts/ci/runner-routing.mts",
		"scripts/test/runner-integrations-enabled.test.ts",
	]) {
		assert.ok(plan([file]).checks.some(isRunnerSpendGuard), file);
	}
	assert.ok(
		!plan(["packages/internal/core/kernel/src/index.ts"]).checks.some(
			isRunnerSpendGuard,
		),
	);
});

test("unrelated changes do not select the betterleaks hang-contract test", () => {
	assert.ok(
		!plan(["packages/internal/core/kernel/src/index.ts"]).checks.some(
			isBetterleaksMainScanTest,
		),
	);
});

const isReadStdinTest = (check: { command: string; args: readonly string[] }) =>
	check.command === "node" &&
	check.args.join(" ") ===
		"--test scripts/test/read-stdin.test.ts scripts/test/job-scope.test.ts";

test("a changed-path stdin reader edit selects its regression tests", () => {
	for (const file of [
		"scripts/lib/read-stdin.mts",
		"scripts/test/read-stdin.test.ts",
		"scripts/test/job-scope.test.ts",
		"scripts/ci/job-scope.mts",
		"scripts/ci/state-machine-scope.mts",
		"scripts/ci/dependent-tests.mts",
		"scripts/ci/impact-classifier.mts",
	]) {
		assert.ok(plan([file]).checks.some(isReadStdinTest), file);
	}
});

const isStateMachineScopeTest = (check: {
	command: string;
	args: readonly string[];
}) =>
	check.command === "node" &&
	check.args.join(" ") === "--test scripts/test/state-machine-scope.test.ts";

test("a state-machine relevance input selects the scope tests", () => {
	for (const file of [
		"scripts/ci/state-machine-scope.mts",
		"scripts/test/state-machine-scope.test.ts",
		"scripts/ci/job-scope.mts",
		"scripts/ci/affected-lanes.mts",
		"scripts/checks/state-machine.sh",
		".agents/skills/verify-cd-fanout/VERIFY.md",
	])
		assert.ok(plan([file]).checks.some(isStateMachineScopeTest), file);
	assert.ok(
		!plan(["docs/ci/performance.md"]).checks.some(isStateMachineScopeTest),
	);
});

test("unrelated changes do not select the stdin reader tests", () => {
	assert.ok(
		!plan(["packages/internal/core/kernel/src/index.ts"]).checks.some(
			isReadStdinTest,
		),
	);
});

const isTsAutocodeSurfaceTest = (check: {
	command: string;
	args: readonly string[];
}) =>
	check.command === "node" &&
	check.args.join(" ") ===
		"--test scripts/test/ts-autocode-consumer-surface.test.ts scripts/test/ts-autocode-grounding-drift.test.ts";

test("a ts-autocode pin bump or a workspace edit selects the consumer-surface test", () => {
	for (const file of [
		"external/ts-autocode",
		"pnpm-workspace.yaml",
		"tools/pins/siblings.json",
		"scripts/test/ts-autocode-consumer-surface.test.ts",
		"scripts/test/ts-autocode-grounding-drift.test.ts",
	]) {
		assert.ok(plan([file]).checks.some(isTsAutocodeSurfaceTest), file);
	}
});

test("Effect checker upgrades select diagnostics for both staged and PR changes", () => {
	for (const staged of [true, false]) {
		const checks = plan(["tools/effect-tsgo/package.json"], { staged }).checks;
		assert.deepEqual(
			checks
				.filter((check) => check.args[1] === "typecheck:effect")
				.map((check) => check.args),
			[
				[
					"run",
					"typecheck:effect",
					"--",
					staged ? "--staged" : "--base=origin/main",
				],
			],
		);
	}
});

test("a change to what the grounding drift test compiles granular.ts with selects it", () => {
	for (const file of [
		"packages/internal/runtime/core/src/json.ts",
		"packages/internal/runtime/core/src/training/types.ts",
		"packages/internal/runtime/core/tsconfig.json",
		"tsconfig.base.json",
	]) {
		assert.ok(
			plan([file], { importsTsAutocode: () => false }).checks.some(
				isTsAutocodeSurfaceTest,
			),
			file,
		);
	}
});

test("unrelated changes do not select the ts-autocode consumer-surface test", () => {
	for (const file of [
		"packages/internal/core/kernel/src/index.ts",
		"tools/pins/README.md",
	]) {
		assert.ok(!plan([file]).checks.some(isTsAutocodeSurfaceTest), file);
	}
});

test("a package source or test file that imports ts-autocode selects the consumer-surface test", () => {
	const importing = new Set([
		"packages/internal/core/codegen/src/text.ts",
		"packages/internal/runtime/core/test/define-grounding.test.ts",
	]);
	const importsTsAutocode = (file: string) => importing.has(file);
	for (const file of importing) {
		assert.ok(
			plan([file], { importsTsAutocode }).checks.some(isTsAutocodeSurfaceTest),
			file,
		);
	}
	assert.ok(
		!plan(["packages/internal/core/codegen/src/tree.ts"], {
			importsTsAutocode,
		}).checks.some(isTsAutocodeSurfaceTest),
	);
	// Only TypeScript under packages/ is read: the surface test scans nothing else.
	for (const file of [
		"apps/site/src/lib/x.ts",
		"packages/internal/core/commands/README.md",
	]) {
		assert.ok(
			!plan([file], { importsTsAutocode: () => true }).checks.some(
				isTsAutocodeSurfaceTest,
			),
			file,
		);
	}
});

test("a ts-autocode specifier in any quote, a template literal's included, names ts-autocode", () => {
	for (const text of [
		'import { discoverInSource } from "ts-autocode-training";',
		"const m = await import('ts-autocode-grounding');",
		"const m = await import(`ts-autocode-training`);",
		'export * from "ts-autocode-grounding/sub";',
	]) {
		assert.ok(namesTsAutocode(text), text);
	}
	for (const text of [
		'import x from "not-ts-autocode";',
		'import x from "ts-autocode-trainingX";',
		"// ts-autocode is a submodule",
	]) {
		assert.ok(!namesTsAutocode(text), text);
	}
});

test("by default the policy reads a changed package file for a ts-autocode import", () => {
	assert.ok(
		plan(["packages/internal/core/codegen/src/trainables.ts"]).checks.some(
			isTsAutocodeSurfaceTest,
		),
	);
	for (const file of [
		"packages/internal/core/kernel/src/index.ts",
		"packages/internal/core/codegen/src/no-such-file.ts",
	]) {
		assert.ok(!plan([file]).checks.some(isTsAutocodeSurfaceTest), file);
	}
});

test("gate script changes select the optimizexp drift lane", () => {
	const { checks } = plan(["scripts/checks/optimizexp.mts"]);
	assert.ok(checks.some(isOptimizexpLane));
});

test("unrelated changes do not select the optimizexp drift lane", () => {
	const { checks } = plan(["packages/internal/core/kernel/src/index.ts"]);
	assert.ok(!checks.some(isOptimizexpLane));
});

test("a change to anything that guards signed local runs runs those guards", () => {
	const guardTests = [
		"scripts/test/attestation.test.ts",
		"scripts/test/verify-attestation.test.ts",
		"scripts/test/attested-jobs.test.ts",
		"scripts/test/merge-group-gate.test.ts",
		"scripts/test/lint-actions-runner.test.ts",
		"scripts/test/github-pr-target.test.ts",
		"scripts/test/github-status-permission.test.ts",
		"scripts/test/github-merge-group.test.ts",
		"scripts/test/local-merge-group.test.ts",
	];
	const runsGuards = (checks: Check[]) => {
		const tests = checks.find(
			(check) =>
				check.command === "node" &&
				check.args.includes("scripts/test/attestation.test.ts"),
		);
		return {
			tests: guardTests.every((file) => tests?.args.includes(file) === true),
			nodeTest: tests?.args[0] === "--test",
			actionsLint: checks.some(
				(check) =>
					check.command === "pnpm" &&
					check.args.join(" ") === "run actions:lint",
			),
		};
	};
	// Each of these alone, with nothing else changed: a key-only change, a
	// workflow-only change, the verifier, the description, the lint.
	for (const file of [
		".github/workflows/hobo-ci.yml",
		".github/workflows/release-hobo.yml",
		".github/actions/route-runner/action.yml",
		".github/actions/route-runner/anything-new.sh",
		"scripts/ci/attested-jobs.json",
		"scripts/ci/attestation.mts",
		"scripts/ci/verify-attestation.mts",
		"scripts/checks/lint-actions.ts",
		".hobo/ci-attestors.json",
		"scripts/ci/local-attest.mts",
		"scripts/ci/github-target.mts",
		"scripts/ci/github-pr-target.mts",
		"scripts/ci/github-status-permission.mts",
		"scripts/ci/github-merge-group.mts",
		"scripts/test/github-status-permission.test.ts",
		"scripts/test/github-merge-group.test.ts",
		"scripts/test/local-merge-group.test.ts",
		"scripts/test/merge-group-gate.test.ts",
	]) {
		for (const overrides of [
			{},
			{ staged: true },
			{ workspaceTestsCoveredExternally: true },
		])
			assert.deepEqual(
				runsGuards(plan([file], overrides).checks),
				{ tests: true, nodeTest: true, actionsLint: true },
				`${file} ${JSON.stringify(overrides)}`,
			);
	}
	// And not for a change that touches none of it.
	for (const file of [
		"docs/reference/glossary.md",
		"packages/internal/core/kernel/src/index.ts",
		".github/workflows/pricing-ci.yml",
		".hobo/ci.json",
		"scripts/ci/affected-lanes.mts",
	])
		assert.deepEqual(
			runsGuards(plan([file]).checks),
			{ tests: false, nodeTest: false, actionsLint: false },
			file,
		);
});

const isEffectTypecheck = (check: Check) =>
	check.command === "pnpm" &&
	check.args[0] === "run" &&
	check.args[1] === "typecheck:effect";

const isDomainBoundaries = (check: Check) =>
	check.command === "pnpm" &&
	check.args[0] === "run" &&
	check.args[1] === "lint:domain-boundaries";

test("backend-routing and root tsconfig edits select Effect/Alchemy gates", () => {
	for (const file of [
		"packages/internal/economics/backend-routing/src/domain/Routing.model.ts",
		"packages/internal/economics/backend-routing/test/backend-routing-domain.test.ts",
		"tsconfig.base.json",
		"tsconfig.json",
	]) {
		assert.ok(
			plan([file]).checks.some(isEffectTypecheck),
			`typecheck:effect for ${file}`,
		);
	}
	for (const file of [
		"packages/internal/economics/backend-routing/src/domain/Routing.model.ts",
		"packages/internal/economics/backend-routing/test/backend-routing-domain.test.ts",
	]) {
		assert.ok(
			plan([file]).checks.some(isDomainBoundaries),
			`lint:domain-boundaries for ${file}`,
		);
	}
});

test("UI discovery manifest changes select the visual-token gate", () => {
	for (const file of [
		"packages/internal/ui/connect/package.json",
		"apps/mcp/package.json",
		"packages/internal/runtime/local/package.json",
		"examples/custom-ui/package.json",
		"apps/web/package.json",
	]) {
		const { checks } = plan([file]);
		assert.ok(
			checks.some((check) => check.args.join(" ") === "run design:lint"),
			file,
		);
	}
});

test("leaves formatting and the plugin check to the CI lane that already ran them", () => {
	const files = ["scripts/ci/ci-lanes.mts", "apps/agent-plugin/src/index.ts"];
	const own = plan(files).checks;
	assert.ok(own.some(lintCheck));
	assert.ok(own.some((c) => c.args.join(" ") === "run agent-plugin:check"));
	const covered = plan(files, {
		formatCoveredExternally: true,
		pluginCheckCoveredExternally: true,
	}).checks;
	assert.ok(!covered.some(lintCheck));
	assert.ok(
		!covered.some((c) => c.args.join(" ") === "run agent-plugin:check"),
	);
});
