import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
	decidePhaseReuse,
	defaultRequiredGateJobs,
} from "../ci/phase-reuse.mts";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const TREE_1 = "1".repeat(40);
const TREE_2 = "2".repeat(40);
const REPO = "Hobo-Labs/HoBo";
const PASSING_GATE_JOBS = async () => [
	{ name: "PR impact gate", status: "completed", conclusion: "success" },
];

describe("phase-reuse", () => {
	it("reuses prior green pull_request or workflow_dispatch runs matching the same tree SHA", async () => {
		const decision = await decidePhaseReuse({
			eventName: "pull_request",
			workflowBasename: "hobo-ci.yml",
			repository: REPO,
			targetSha: SHA_A,
			targetTree: TREE_1,
			requiredGateJobs: defaultRequiredGateJobs("hobo-ci.yml"),
			runs: [
				{
					id: 101,
					event: "pull_request",
					status: "completed",
					conclusion: "success",
					path: ".github/workflows/hobo-ci.yml",
					head_sha: SHA_B,
					head_tree_id: TREE_1,
					repository: { full_name: REPO },
					head_repository: { full_name: REPO },
				},
			],
			resolveCommitTree: async () => undefined,
			readJobs: PASSING_GATE_JOBS,
		});
		assert.equal(decision.reuse, true);
		assert.equal(decision.runId, 101);
	});

	it("refuses reuse when no green run matches the target tree", async () => {
		const decision = await decidePhaseReuse({
			eventName: "pull_request",
			workflowBasename: "hobo-ci.yml",
			repository: REPO,
			targetSha: SHA_A,
			targetTree: TREE_1,
			requiredGateJobs: defaultRequiredGateJobs("hobo-ci.yml"),
			runs: [
				{
					id: 102,
					event: "pull_request",
					status: "completed",
					conclusion: "success",
					path: ".github/workflows/hobo-ci.yml",
					head_sha: SHA_B,
					head_tree_id: TREE_2,
					repository: { full_name: REPO },
					head_repository: { full_name: REPO },
				},
			],
			resolveCommitTree: async () => TREE_2,
			readJobs: PASSING_GATE_JOBS,
		});
		assert.equal(decision.reuse, false);
	});

	it("refuses skipped draft runs whose required gate job was skipped", async () => {
		const decision = await decidePhaseReuse({
			eventName: "pull_request",
			workflowBasename: "hobo-ci.yml",
			repository: REPO,
			targetSha: SHA_A,
			targetTree: TREE_1,
			requiredGateJobs: defaultRequiredGateJobs("hobo-ci.yml"),
			runs: [
				{
					id: 103,
					event: "pull_request",
					status: "completed",
					conclusion: "success",
					path: ".github/workflows/hobo-ci.yml",
					head_sha: SHA_B,
					head_tree_id: TREE_1,
					repository: { full_name: REPO },
					head_repository: { full_name: REPO },
				},
			],
			resolveCommitTree: async () => undefined,
			readJobs: async () => [
				{ name: "PR impact gate", status: "completed", conclusion: "skipped" },
			],
		});
		assert.equal(decision.reuse, false);
	});

	it("refuses fork head repositories and current run self-matches", async () => {
		const decision = await decidePhaseReuse({
			eventName: "pull_request",
			workflowBasename: "hobo-ci.yml",
			repository: REPO,
			currentRunId: 105,
			targetSha: SHA_A,
			targetTree: TREE_1,
			requiredGateJobs: defaultRequiredGateJobs("hobo-ci.yml"),
			runs: [
				{
					id: 104,
					event: "pull_request",
					status: "completed",
					conclusion: "success",
					path: ".github/workflows/hobo-ci.yml",
					head_sha: SHA_B,
					head_tree_id: TREE_1,
					repository: { full_name: REPO },
					head_repository: { full_name: "fork-owner/HoBo" },
				},
				{
					id: 105,
					event: "pull_request",
					status: "completed",
					conclusion: "success",
					path: ".github/workflows/hobo-ci.yml",
					head_sha: SHA_A,
					head_tree_id: TREE_1,
					repository: { full_name: REPO },
					head_repository: { full_name: REPO },
				},
			],
			resolveCommitTree: async () => undefined,
			readJobs: PASSING_GATE_JOBS,
		});
		assert.equal(decision.reuse, false);
	});

	it("matches pr-fabric-tested artifact trees when the required gate succeeded", async () => {
		const decision = await decidePhaseReuse({
			eventName: "merge_group",
			workflowBasename: "hobo-ci.yml",
			repository: REPO,
			targetSha: SHA_A,
			targetTree: TREE_1,
			requiredGateJobs: defaultRequiredGateJobs("hobo-ci.yml"),
			runs: [
				{
					id: 106,
					event: "pull_request",
					status: "completed",
					conclusion: "success",
					path: ".github/workflows/hobo-ci.yml",
					head_sha: SHA_B,
					head_tree_id: TREE_2,
					repository: { full_name: REPO },
					head_repository: { full_name: REPO },
				},
			],
			resolveCommitTree: async () => TREE_2,
			readArtifacts: async () => [
				{
					name: `pr-fabric-tested-${SHA_B}-${TREE_1}`,
					expired: false,
				},
			],
			readJobs: PASSING_GATE_JOBS,
		});
		assert.equal(decision.reuse, true);
		assert.equal(decision.runId, 106);
	});

	it("allows push to main to reuse green merge_group runs matching the tree", async () => {
		const decision = await decidePhaseReuse({
			eventName: "push",
			workflowBasename: "release-hobo.yml",
			repository: REPO,
			targetSha: SHA_A,
			targetTree: TREE_1,
			requiredGateJobs: defaultRequiredGateJobs("release-hobo.yml"),
			runs: [
				{
					id: 55,
					event: "merge_group",
					status: "completed",
					conclusion: "success",
					path: ".github/workflows/release-hobo.yml",
					head_sha: SHA_B,
					repository: { full_name: REPO },
					head_repository: { full_name: REPO },
				},
			],
			resolveCommitTree: async () => TREE_1,
			readJobs: async () => [
				{
					name: "HoBo release PR gate (required)",
					status: "completed",
					conclusion: "success",
				},
			],
		});
		assert.equal(decision.reuse, true);
		assert.equal(decision.runId, 55);
	});

	it("imports node builtins only", () => {
		const source = readFileSync("scripts/ci/phase-reuse.mts", "utf8");
		const specifiers = [...source.matchAll(/from "([^"]+)"/gu)].map(
			(match) => match[1],
		);
		assert.ok(specifiers.length > 0);
		for (const specifier of specifiers) {
			assert.match(specifier ?? "", /^node:/u);
		}
	});
});
