import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadLanes, plan } from "../ci/ci-lanes.mts";
import { packagesScriptsTestsImport } from "../ci/scripts-test-imports.mts";
import { testRunner } from "./support/test-runner.ts";

const { describe, it } = await testRunner();

describe("manual scripts verification", () => {
	const lanes = loadLanes("scripts/ci/lanes");

	it("plans harness suites only in the manually dispatched workflow", () => {
		for (const event of ["workflow_dispatch", "pull_request", "merge_group"]) {
			const { planned } = plan({
				event,
				lanes,
				changed: null,
				attestedJobs: [],
				scope: () => ({ needed: true, reason: "fixture" }),
				targetSeconds: 180,
				maxBuckets: 3,
				cpus: 4,
			});
			for (const suite of [
				"scripts-tests",
				"ci-guard",
				"ci-runner-image",
				"ci-deps-image",
			])
				assert.equal(planned.includes(suite), event === "workflow_dispatch");
		}
		const workflow = readFileSync(".github/workflows/verification.yml", "utf8");
		const atIndent = (spaces: number, pattern: string) =>
			new RegExp(`^${" ".repeat(spaces)}${pattern}`, "mu");
		assert.match(workflow, atIndent(2, "workflow_dispatch:"));
		assert.doesNotMatch(
			workflow,
			atIndent(2, "(?:pull_request|merge_group|push|schedule):"),
		);
		const workflowOption = (suite: string) => atIndent(10, `- ${suite}$`);
		assert.match(workflow, workflowOption("scripts-tests"));
		assert.match(workflow, workflowOption("ci-guard"));
		assert.match(workflow, workflowOption("ci-runner-image"));
		assert.match(workflow, workflowOption("ci-deps-image"));
	});

	it("builds imported packages before it runs the script and root harness tests", () => {
		const script = readFileSync("scripts/ci/lanes/scripts-tests.sh", "utf8");
		const build = script.indexOf("pnpm exec turbo run build");
		assert.ok(build >= 0);
		assert.ok(script.indexOf("pnpm run test:scripts --include-manual") > build);
		assert.ok(script.indexOf("pnpm run test:root --manual") > build);
		assert.ok(
			script.indexOf("pnpm --filter @hobo/agent-skills run test") > build,
		);
		assert.ok(packagesScriptsTestsImport().includes("@hobo/core"));
	});

	it("builds a runner image manually without publishing it", () => {
		const directory = mkdtempSync(join(tmpdir(), "hobo-manual-image-"));
		const log = join(directory, "calls");
		try {
			writeFileSync(
				join(directory, "node"),
				'#!/usr/bin/env bash\nprintf "%s\\n" "$*" >> "$IMAGE_CALLS"\n[[ "$*" == *ensure-ci-worker-image.mts* ]] && exit 1\nexit 0\n',
				{ mode: 0o755 },
			);
			const result = spawnSync(
				"bash",
				["scripts/ci/lanes/ci-runner-image.sh"],
				{
					encoding: "utf8",
					env: {
						...process.env,
						PATH: `${directory}:${process.env.PATH ?? ""}`,
						EVENT_NAME: "workflow_dispatch",
						GITHUB_REPOSITORY: "Hobo-Labs/HoBo",
						IMAGE_CALLS: log,
						LANE_ARTIFACTS: directory,
					},
				},
			);
			assert.equal(result.status, 0, result.stderr);
			assert.ok(existsSync(log));
			const calls = readFileSync(log, "utf8");
			assert.match(calls, /run-job-command-report\.mts/u);
			assert.doesNotMatch(calls, /push-ci-runner-image-ghcr\.mts/u);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});
});
