import assert from "node:assert/strict";
import { it } from "node:test";
import { divertSaturatedPrBatch, type JsonValue } from "../ci/route-runner.mts";
import {
	LIMITS,
	NOW,
	readQueue,
	runnerPage,
	timelyJobs,
} from "./support/routing-regressions.ts";

const divert = (page: JsonValue, batchJobs: number | undefined) =>
	divertSaturatedPrBatch({
		read: readQueue(page, timelyJobs(["hobo"])),
		repository: "o/r",
		ownRunId: 99,
		labels: {
			fleet: "hobo",
			trunk: "hobo-trunk",
			local: "hobo-local-host",
			github: "ubuntu-24.04",
			box: "hobo-box",
		},
		fleetLabel: "hobo",
		localEnrolled: false,
		trunkLend: false,
		limits: LIMITS,
		now: () => NOW,
		sleep: async () => {},
		candidates: [],
		publicRepository: true,
		runId: "47656392626",
		batchJobs,
	});

it("keeps a 14-job PR batch off one unreadable-page hobo slot (2026-12-06 run 47656392626)", async () => {
	const unreadable = { message: "Resource not accessible by integration" };
	assert.equal((await divert(unreadable, undefined))?.runner, "hobo");
	assert.equal(await divert(unreadable, 14), undefined);
});

it("still diverts a PR batch to hobo when its idle runners finish it within the wave limit", async () => {
	assert.equal(
		(await divert(runnerPage({ label: "hobo", idle: 7 }), 14))?.runner,
		"hobo",
	);
	assert.equal(
		await divert(runnerPage({ label: "hobo", idle: 6 }), 14),
		undefined,
	);
});
