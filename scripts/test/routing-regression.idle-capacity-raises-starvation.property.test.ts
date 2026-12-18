import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { it } from "node:test";
import fc from "fast-check";
import { starvedWithCapacity } from "../ci/pool-routing.mts";
import { SEED } from "./support/routing-regressions.ts";

it("HOB-23: a pool with capacity and eligible queued work for two ticks raises STARVED_WITH_CAPACITY instead of idling silently", () => {
	fc.assert(
		fc.property(
			fc.integer({ min: 1, max: 6 }),
			fc.integer({ min: 1, max: 200 }),
			fc.integer({ min: 2, max: 50 }),
			(freeSlots, eligibleJobs, ticksWithoutLaunch) => {
				assert.equal(
					starvedWithCapacity({
						freeSlots,
						eligibleJobs,
						ticksWithoutLaunch,
					}),
					true,
				);
			},
		),
		{ seed: SEED + 20, numRuns: 100 },
	);
	const cli = spawnSync(
		"node",
		[
			"scripts/ci/pick-job.mts",
			"starved",
			"--free",
			"2",
			"--eligible",
			"148",
			"--ticks",
			"2",
		],
		{ encoding: "utf8" },
	);
	assert.equal(cli.status, 3);
	assert.match(cli.stderr, /STARVED_WITH_CAPACITY/u);
});
