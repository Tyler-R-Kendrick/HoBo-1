import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	expandShardUnits,
	MAIN_WORKSPACE_SHARD_BUDGET_SECONDS,
	MAIN_WORKSPACE_SHARD_MAX_SPREAD_SECONDS,
	maxShardLoadSeconds,
	partitionUnitsByWeight,
	planDependentTests,
	planShardCountBalanced,
	planUnitLoadSeconds,
	readRepo,
	shardLoadSpreadSeconds,
	shardUnitSeconds,
	type TestPlan,
	testWorkspaceUnits,
} from "../ci/dependent-tests.mts";
import { loadWorkspaceDurations } from "../ci/workspace-test-durations.mts";

describe("workspace test duration balancing", () => {
	it("weights subset packages by selected test files", () => {
		const repo = readRepo();
		const plan = planDependentTests(
			["tools/redaction-test-harness/src/index.ts"],
			repo,
		);
		assert.equal(plan.mode, "scoped");
		if (plan.mode !== "scoped") return;
		const durations = loadWorkspaceDurations();
		const subsetDir = "apps/cli";
		assert.ok(plan.subsets.has(subsetDir));
		const whole = planUnitLoadSeconds(
			{
				mode: "scoped",
				full: [subsetDir],
				subsets: new Map(),
				skipped: [],
			},
			subsetDir,
			repo,
			durations,
		);
		const partial = planUnitLoadSeconds(plan, subsetDir, repo, durations);
		assert.ok(partial < whole);
	});

	it("keeps the slowest shard under the target for a scoped plan", () => {
		const plan: TestPlan = {
			mode: "scoped",
			full: [
				"apps/cli",
				"packages/internal/core/kernel",
				"packages/internal/ci/core",
			],
			subsets: new Map([
				["packages/internal/providers/ci/gh-actions", ["test/x.test.ts"]],
			]),
			skipped: [],
		};
		const durations = loadWorkspaceDurations();
		const repo = readRepo();
		const count = planShardCountBalanced(
			plan,
			[],
			8,
			120,
			durations,
			undefined,
			repo,
		);
		const units = expandShardUnits(
			plan,
			[
				"apps/cli",
				"packages/internal/core/kernel",
				"packages/internal/ci/core",
				"packages/internal/providers/ci/gh-actions",
			],
			durations,
			repo,
		);
		const peak = maxShardLoadSeconds(units, durations, count, (unit) =>
			shardUnitSeconds(plan, unit, repo, durations),
		);
		assert.ok(
			peak <= 120,
			`peak load ${peak}s exceeds 120s cap with ${count} shards`,
		);
	});

	it("isolates the heaviest workspace on its own shard when needed", () => {
		const durations = loadWorkspaceDurations();
		const parts = partitionUnitsByWeight(
			[
				"apps/cli",
				"packages/internal/core/kernel",
				"packages/internal/ci/core",
			],
			durations,
			2,
		);
		const hoboShard = parts.findIndex((shard) => shard.includes("apps/cli"));
		assert.equal(parts[hoboShard]?.length, 1);
	});

	it("spreads expanded repo-wide workspace units within the main shard budget", () => {
		const durations = loadWorkspaceDurations();
		const repo = readRepo();
		const plan = planDependentTests([], repo);
		const units = expandShardUnits(
			plan,
			testWorkspaceUnits(plan, repo.workspaces),
			durations,
			repo,
		);
		const weight = (unit: string) =>
			shardUnitSeconds(plan, unit, repo, durations);
		const count = planShardCountBalanced(
			plan,
			repo.workspaces,
			8,
			120,
			durations,
			undefined,
			repo,
		);
		const parts = partitionUnitsByWeight(units, durations, count, weight);
		assert.equal(parts.length, count);
		const loads = parts.map((part) =>
			part.reduce((sum, unit) => sum + weight(unit), 0),
		);
		const peak = Math.max(...loads);
		const spread = peak - Math.min(...loads);
		assert.ok(
			peak <= MAIN_WORKSPACE_SHARD_BUDGET_SECONDS,
			`peak load ${peak}s exceeds the ${MAIN_WORKSPACE_SHARD_BUDGET_SECONDS}s budget with ${count} shards`,
		);
		assert.ok(
			spread <= MAIN_WORKSPACE_SHARD_MAX_SPREAD_SECONDS,
			`repo-wide shard loads diverged by ${spread}s: ${loads.join(", ")}`,
		);
	});

	it("adds shards until scoped loads spread within the main cap", () => {
		const durations = loadWorkspaceDurations();
		const repo = readRepo();
		const plan = planDependentTests(["docs/ci/performance.md"], repo);
		if (plan.mode !== "scoped") return;
		const units = testWorkspaceUnits(plan, repo.workspaces);
		if (units.length < 2) return;
		const count = planShardCountBalanced(
			plan,
			repo.workspaces,
			8,
			180,
			durations,
			undefined,
			repo,
			MAIN_WORKSPACE_SHARD_MAX_SPREAD_SECONDS,
		);
		const spread = shardLoadSpreadSeconds(units, durations, count, (unit) =>
			planUnitLoadSeconds(plan, unit, repo, durations),
		);
		assert.ok(spread <= MAIN_WORKSPACE_SHARD_MAX_SPREAD_SECONDS);
	});
});
