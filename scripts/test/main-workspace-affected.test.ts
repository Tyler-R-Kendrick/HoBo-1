import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { mainGateScope } from "../ci/affected-lanes.mts";
import {
	intersectScopedPlanWithTurboAffected,
	planCommands,
	planDependentTests,
	planUnits,
	readRepo,
} from "../ci/dependent-tests.mts";

const workflow = readFileSync(
	join(
		import.meta.dirname,
		"..",
		"..",
		"scripts/test/fixtures/legacy-hobo-fabric.yml",
	),
	"utf8",
);

describe("main workspace affected-only", () => {
	it("runs repo-wide workspace tests only when the gate widens", () => {
		assert.deepEqual(
			mainGateScope(["packages/internal/core/kernel/src/x.ts"]).mode,
			"affected",
		);
		assert.deepEqual(mainGateScope(["pnpm-lock.yaml"]).mode, "repo-wide");
	});

	it("passes turbo --affected when HOBO_TURBO_USE_AFFECTED is set", () => {
		const prior = process.env.HOBO_TURBO_USE_AFFECTED;
		process.env.HOBO_TURBO_USE_AFFECTED = "1";
		try {
			const commands = planCommands(
				{ mode: "all", reason: "test" },
				[],
				"2",
				() => [],
			);
			assert.ok(commands[0]?.includes("--affected"));
		} finally {
			if (prior === undefined) delete process.env.HOBO_TURBO_USE_AFFECTED;
			else process.env.HOBO_TURBO_USE_AFFECTED = prior;
		}
	});

	it("keeps a private redaction test and its readers out of unrelated CLI suites", () => {
		const repo = readRepo();
		const path = "tools/redaction-test-harness/test/linear-time.test.ts";
		const selected = planDependentTests([path], repo);
		assert.equal(selected.mode, "scoped");
		if (selected.mode !== "scoped") return;
		assert.deepEqual(selected.subsets.get("tools/redaction-test-harness"), [
			"test/linear-time.test.ts",
		]);
		assert.ok(selected.subsets.has("packages/internal/testing/conformance"));
		assert.ok(!planUnits(selected, repo.workspaces).includes("apps/cli"));
	});

	it("intersects a fat planner closure with turbo affected directories", () => {
		const repo = readRepo();
		const fat = planDependentTests(
			["tools/redaction-test-harness/src/index.ts"],
			repo,
		);
		assert.equal(fat.mode, "scoped");
		const narrow = intersectScopedPlanWithTurboAffected(
			fat,
			new Set(["tools/redaction-test-harness", "apps/cli"]),
			repo.workspaces,
		);
		assert.ok(
			planUnits(narrow, repo.workspaces).length <
				planUnits(fat, repo.workspaces).length,
		);
		assert.equal(narrow.mode, "scoped");
		if (narrow.mode !== "scoped") return;
		assert.deepEqual(narrow.full, ["tools/redaction-test-harness"]);
		assert.ok(narrow.subsets.has("apps/cli"));
	});

	it("plans one package and turbo dependents for a single-package test edit", () => {
		const repo = readRepo();
		const path = "packages/internal/ci/agent/test/daemon-config.test.ts";
		const raw = planDependentTests([path], repo);
		assert.equal(raw.mode, "scoped");
		if (raw.mode !== "scoped") return;
		assert.ok(raw.full.includes("packages/internal/ci/agent"));
		const affected = new Set(["packages/internal/ci/agent", "apps/cli"]);
		const aligned = intersectScopedPlanWithTurboAffected(
			raw,
			affected,
			repo.workspaces,
		);
		assert.deepEqual(
			[...planUnits(aligned, repo.workspaces)].sort(),
			["packages/internal/ci/agent", "apps/cli"].sort(),
		);
	});

	it("intersects import-walk plans with turbo --affected before main sharding", () => {
		const planner = readFileSync(
			join(import.meta.dirname, "..", "ci", "plan-main-workspace-shards.mts"),
			"utf8",
		);
		const dependent = readFileSync(
			join(import.meta.dirname, "..", "ci", "dependent-tests.mts"),
			"utf8",
		);
		assert.match(planner, /planDependentTestsForTurboAffected/u);
		assert.match(planner, /planHasWorkspaceWork/u);
		assert.match(planner, /count === 0[\s\S]*"\[\]"/u);
		assert.match(workflow, /PLAN_RESULT" != "success"/u);
		// An empty plan (`shards=[]`) passes the finish job without shards
		// (finding 0139); main-gate-finish.test.ts runs that step's cases.
		assert.match(
			workflow,
			/PLAN_SHARDS" = "\[\]"[\s\S]*No workspace test shards planned/u,
		);
		assert.match(planner, /TURBO_SCM_BASE/u);
		assert.match(dependent, /planDependentTestsForTurboAffected/u);
		assert.match(dependent, /intersectScopedPlanWithTurboAffected/u);
	});

	it("runs the plan and main's deps layer check in one install-free job", () => {
		const planStart = workflow.indexOf("  main-gate-plan:");
		const mainStart = workflow.indexOf("  main-gate:", planStart);
		const plan = workflow.slice(planStart, mainStart);
		assert.match(plan, /plan-main-workspace-shards\.mts/u);
		assert.match(
			plan,
			/needs: \[relay-main-gate-plan, route, ci-runner-image\]/u,
		);
		assert.match(plan, /name: Promote verified deps image/u);
		assert.doesNotMatch(plan, /pnpm-install\.mts/u);
		assert.match(plan, /HOBO_TURBO_INVOKER: mise/u);
	});

	it("wires TURBO_SCM_BASE and HOBO_TURBO_USE_AFFECTED on main workspace tests", () => {
		const start = workflow.indexOf("  main_workspace_tests:");
		const finish = workflow.indexOf("  main_gate_finish:", start);
		const block = workflow.slice(start, finish);
		assert.match(
			block,
			/TURBO_SCM_BASE: \$\{\{ needs\.main-gate-plan\.outputs\.main_base \}\}/u,
		);
		assert.match(block, /HOBO_TURBO_USE_AFFECTED:/u);
		assert.doesNotMatch(block, /HOBO_TURBO_CONCURRENCY: "1"/u);
	});
});
