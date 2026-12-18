import assert from "node:assert/strict";
import { it } from "node:test";
import fc from "fast-check";
import { selfHostedLadder } from "../ci/route-runner.mts";
import {
	LABEL,
	LIMITS,
	NOW,
	readQueue,
	runnerPage,
	SEED,
	timelyJobs,
} from "./support/routing-regressions.ts";

it("merge-group tier: a pool without measured healthy pickups never takes a merge group's job", async () => {
	const quietPeer = "hobo";
	const ladder = (runId: string, jobs: readonly string[]) =>
		selfHostedLadder({
			read: readQueue(
				runnerPage({ label: LABEL, idle: 1 }, { label: quietPeer, idle: 1 }),
				timelyJobs(jobs),
			),
			repository: "o/r",
			ownRunId: 99,
			now: () => NOW,
			fleetLabel: LABEL,
			peerPools: [{ label: quietPeer, tier: "fleet" }],
			candidates: [],
			limits: LIMITS,
			publicRepository: true,
			runId,
			admitOnDemand: true,
			minHealth: "healthy",
		});
	await fc.assert(
		fc.asyncProperty(fc.string(), async (runId) => {
			assert.equal((await ladder(runId, [LABEL]))?.runner, LABEL);
			assert.equal(await ladder(runId, []), undefined);
		}),
		{ seed: SEED + 41, numRuns: 40 },
	);
});
