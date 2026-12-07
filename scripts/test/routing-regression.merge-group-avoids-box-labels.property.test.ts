import assert from "node:assert/strict";
import { it } from "node:test";
import fc from "fast-check";
import { JOB_MATCHERS } from "../ci/pool-routing.mts";
import {
	DEFAULT_GITHUB_MACHINE_TYPE,
	mergeGroupRunsOn,
} from "../ci/route-runner.mts";
import { RUNS, SEED } from "./support/routing-regressions.ts";

const HOSTED_IMAGE = /^(?:ubuntu|windows|macos)-/u;
const captured = new Set<string>(
	Object.values(JOB_MATCHERS).flatMap((matcher) => matcher.labelsAny),
);

it("#3600: a merge-group route never asks for a GitHub-hosted label a self-hosted pool registers (box runners took merge jobs and preflight cancelled them)", () => {
	fc.assert(
		fc.property(
			fc.constantFrom(
				DEFAULT_GITHUB_MACHINE_TYPE,
				"ubuntu-26.04",
				"ubuntu-slim",
				"hobo",
				"hobo-trunk",
				"agent37",
				...captured,
			),
			fc.constantFrom("merge_group", "pull_request", "push", undefined),
			(runner, event) => {
				const runsOn = mergeGroupRunsOn(runner, event);
				if (event !== "merge_group") assert.equal(runsOn, runner);
				else
					assert.ok(
						!(HOSTED_IMAGE.test(runsOn) && captured.has(runsOn)),
						`${runner} -> ${runsOn}`,
					);
			},
		),
		{ seed: SEED + 31, numRuns: RUNS },
	);
});
