import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { parseProviderLedger, selfHostedLadder } from "../ci/route-runner.mts";
import {
	labelTruth,
	measureTrafficShares,
	projectedReader,
	RECORDING_KIND,
	type Recording,
	readRecording,
	replay,
} from "../ci/routing-replay.mts";

const config = readFileSync(
	join(import.meta.dirname, "../../.hobo/ci.json"),
	"utf8",
);
const at = (minute: number) =>
	new Date(Date.parse("2026-12-01T18:00:00Z") + minute * 60_000).toISOString();

const tiny: Recording = {
	v: 1,
	kind: RECORDING_KIND,
	repository: "Hobo-Labs/HoBo",
	from: at(0),
	to: at(60),
	capturedAt: at(61),
	configCommit: "test",
	config,
	runs: [
		{
			id: 10,
			path: ".github/workflows/hobo-ci.yml",
			event: "pull_request",
			createdAt: at(0),
			headSha: "a",
			attempts: [
				{
					attempt: 1,
					startedAt: at(0),
					jobs: [
						{
							id: 1,
							name: "Route runners",
							labels: ["ubuntu-24.04"],
							createdAt: at(0),
							startedAt: at(1),
							completedAt: at(2),
							conclusion: "success",
							runnerName: "GitHub Actions 1",
						},
						{
							id: 2,
							name: "Workspace test shard 0",
							labels: ["hobo-arc"],
							createdAt: at(2),
							startedAt: null,
							completedAt: at(40),
							conclusion: "cancelled",
							runnerName: null,
						},
					],
				},
				{
					attempt: 2,
					startedAt: at(45),
					jobs: [
						{
							id: 3,
							name: "Workspace test shard 0",
							labels: ["ubuntu-24.04"],
							createdAt: at(46),
							startedAt: at(47),
							completedAt: at(55),
							conclusion: "success",
							runnerName: "GitHub Actions 2",
						},
					],
				},
			],
		},
	],
	decisions: [],
};

describe("projecting a recording to what GitHub answered at a past instant", () => {
	const jobsAt = async (minute: number) =>
		(await projectedReader(
			tiny,
			Date.parse(at(minute)),
		)(
			"/repos/Hobo-Labs/HoBo/actions/runs/10/jobs?filter=latest&per_page=100",
		)) as {
			jobs: { id: number; status: string; runner_name: string | null }[];
		};
	const runAt = async (minute: number) =>
		(
			(await projectedReader(
				tiny,
				Date.parse(at(minute)),
			)("/repos/Hobo-Labs/HoBo/actions/runs?per_page=100")) as {
				workflow_runs: { status: string; run_attempt: number }[];
			}
		).workflow_runs[0];

	it("shows only the jobs that existed, in the state they were in", async () => {
		assert.deepEqual(
			(await jobsAt(1.5)).jobs.map((job) => [job.id, job.status]),
			[[1, "in_progress"]],
		);
		assert.deepEqual(
			(await jobsAt(20)).jobs.map((job) => [
				job.id,
				job.status,
				job.runner_name,
			]),
			[
				[1, "completed", "GitHub Actions 1"],
				[2, "queued", null],
			],
		);
		assert.deepEqual(
			(await jobsAt(41)).jobs.map((job) => [
				job.id,
				job.status,
				job.runner_name,
			]),
			[
				[1, "completed", "GitHub Actions 1"],
				[2, "completed", null],
			],
		);
	});

	it("reports a run queued while a job waits, follows a re-run to its new attempt, and finishes the run only when its last job does", async () => {
		assert.deepEqual(
			(await jobsAt(50)).jobs.map((job) => job.id),
			[3],
		);
		assert.deepEqual(
			[(await runAt(20))?.status, (await runAt(20))?.run_attempt],
			["queued", 1],
		);
		assert.equal((await runAt(56))?.status, "completed");
	});

	it("refuses a path the recording cannot answer rather than inventing one", async () => {
		await assert.rejects(
			projectedReader(tiny, Date.parse(at(5)))("/repos/Hobo-Labs/HoBo/pulls"),
		);
	});

	it("counts what really happened on a label as ground truth", () => {
		assert.deepEqual(labelTruth(tiny, "hobo-arc", 120), {
			label: "hobo-arc",
			jobs: 1,
			pickedUp: 0,
			timelyPickups: 0,
			neverStarted: 1,
			waitedMinutes: 38,
		});
	});
});

describe("measured traffic shares", () => {
	it("admits each health state within one point of its target share over 10,000 runs", () => {
		for (const measured of measureTrafficShares())
			assert.ok(
				Math.abs(measured.observedShare - measured.targetShare) < 0.01,
				JSON.stringify(measured),
			);
	});
});

describe("replaying the 2026-12-01 hobo-arc incident from recorded GitHub history", () => {
	const fixture = join(
		import.meta.dirname,
		"fixtures/routing-replay/2026-12-01-hobo-arc.json.gz",
	);
	const original = readRecording(fixture);
	const projectedConfig = JSON.parse(original.config);
	delete projectedConfig.runnerRouting.retiredVariables;
	projectedConfig.runnerRouting.mergeGroup.minPoolHealth = "healthy";
	const recording = { ...original, config: JSON.stringify(projectedConfig) };
	const measured = () => replay(recording, { candidate: selfHostedLadder });

	it("records both on-demand pools as never picking a job up in the window", async () => {
		const { groundTruth } = await measured();
		const byLabel = new Map(groundTruth.map((entry) => [entry.label, entry]));
		for (const label of ["hobo-arc", "hobo-agent37"]) {
			const truth = byLabel.get(label);
			assert.ok(truth && truth.jobs > 0, label);
			assert.equal(truth.pickedUp, 0, label);
		}
	});

	it("sent every recorded external-pool batch to a dead pool in production", async () => {
		const { decisions } = await measured();
		assert.equal(decisions.ladderDecisions, 9);
		assert.equal(decisions.recordedToDeadPool, 9);
	});

	it("never sends a batch to hobo-arc once its probe is stuck, from the recorded telemetry alone", async () => {
		const { decisions } = await measured();
		assert.equal(
			decisions.replays.filter((entry) => entry.candidate === "hobo-arc")
				.length,
			0,
		);
		assert.equal(decisions.candidateToDeadPool, 0);
		assert.ok(
			decisions.replays
				.filter((entry) => entry.candidate !== "github-hosted")
				.every((entry) => entry.candidate === "hobo-agent37"),
		);
	});

	it("sends no batch to a dead pool once every pool has a probe job", async () => {
		const { modeledProbes } = await measured();
		assert.deepEqual(
			[modeledProbes.labels, modeledProbes.mirroring],
			[["hobo-agent37"], "hobo-arc"],
		);
		assert.equal(modeledProbes.candidateToDeadPool, 0);
	});

	it("has the sweep, ticking only when a CI Fabric run was really requested or completed, catch stranded runs within 18 minutes and never a run on a live pool", async () => {
		const { sweep } = await measured();
		assert.equal(sweep.strandedRuns, 8);
		assert.equal(sweep.detected, 6);
		assert.equal(sweep.triggers, 44);
		assert.ok((sweep.maxDetectionMinutes ?? Infinity) <= 18);
		assert.ok(sweep.strandedMinutesWithSweep < sweep.strandedMinutesRecorded);
		assert.equal(sweep.flaggedOnLivePools, 0);
	});

	it("measures the same numbers on every replay", async () => {
		assert.deepEqual(await measured(), await measured());
	});

	it("is a committed recording, not a live read", () => {
		assert.ok(existsSync(fixture));
		assert.equal(recording.configCommit, "e352cc58");
	});
});

describe("replaying the 2026-12-04 merge-queue batches sent to one assumed fleet slot", () => {
	const fixture = join(
		import.meta.dirname,
		"fixtures/routing-replay/2026-12-04-merge-group-hobo.json.gz",
	);
	const recording = readRecording(fixture);
	const measured = () => replay(recording, { candidate: selfHostedLadder });

	it("records every merge-group batch on a fleet label while GitHub-hosted was idle, and the Fabric batches stranded there", async () => {
		const { mergeGroup } = await measured();
		assert.equal(mergeGroup.decisions, 6);
		assert.equal(mergeGroup.recordedToFleet, 6);
		assert.ok(mergeGroup.replays.every((entry) => entry.hostedIdle));
		const fabric = mergeGroup.replays.filter(
			(entry) => entry.workflow === "hobo-ci.yml",
		);
		assert.deepEqual(fabric.map((entry) => entry.recorded).sort(), [
			"hobo",
			"hobo",
			"hobo-trunk",
		]);
		assert.ok(
			fabric.every(
				(entry) =>
					entry.recordedJobsPastLimit >= 14 && entry.recordedWaitMinutes >= 140,
			),
		);
		assert.equal(mergeGroup.recordedJobsPastLimit, 45);
	});

	it("sends every one of those batches to the idle GitHub-hosted runners instead", async () => {
		const { mergeGroup } = await measured();
		assert.equal(mergeGroup.candidateToFleet, 0);
		assert.equal(mergeGroup.candidateToHosted, 6);
		assert.ok(
			mergeGroup.replays.every(
				(entry) => entry.batchJobs !== undefined && entry.batchJobs > 0,
			),
		);
	});

	it("shows GitHub-hosted picking up its jobs on time in the same window", async () => {
		const { mergeGroup } = await measured();
		const hosted = mergeGroup.hostedTruth;
		assert.ok(hosted.pickedUp > 0);
		assert.ok(hosted.timelyPickups / hosted.pickedUp >= 0.85);
	});

	it("measures the same numbers on every replay", async () => {
		assert.deepEqual(await measured(), await measured());
	});

	it("is a committed recording, not a live read", () => {
		assert.ok(existsSync(fixture));
		assert.equal(recording.configCommit, "8915053aa");
	});
});

describe("replaying the 2026-12-05 merge-queue batch admitted to one free slot while GitHub-hosted was busy", () => {
	const fixtures = join(import.meta.dirname, "fixtures/routing-replay");
	const recording = readRecording(
		join(fixtures, "2026-12-05-merge-group-busy-hosted.json.gz"),
	);
	const ledger = parseProviderLedger(
		readFileSync(join(fixtures, "2026-12-05-provider-ledger.json"), "utf8"),
	);
	const measured = () =>
		replay(recording, { candidate: selfHostedLadder, ledger });
	const incident = async () =>
		(await measured()).mergeGroup.replays.find(
			(entry) => entry.runId === 47452986766,
		);

	it("records run 47452986766 on hobo with GitHub-hosted busy and every one of its jobs past the wait limit", async () => {
		const entry = await incident();
		assert.equal(entry?.hostedIdle, false);
		assert.equal(entry?.recorded, "hobo");
		assert.equal(entry?.batchJobs, 16);
		assert.equal(entry?.recordedJobs, 15);
		assert.equal(entry?.recordedJobsPastLimit, 15);
	});

	it("sends that batch to GitHub-hosted, and no batch of the window to a pool that cannot absorb it", async () => {
		const { mergeGroup } = await measured();
		assert.equal((await incident())?.candidate, "ubuntu-24.04");
		assert.equal(mergeGroup.decisions, 4);
		assert.equal(mergeGroup.recordedToFleet, 4);
		assert.equal(mergeGroup.recordedJobsPastLimit, 17);
		assert.equal(mergeGroup.candidateToFleet, 0);
	});

	it("replays against the committed provider ledger snapshot", () => {
		assert.ok(ledger);
		assert.deepEqual(Object.keys(ledger.labels).sort(), [
			"blacksmith-2vcpu-ubuntu-2404",
			"depot-ubuntu-24.04",
		]);
	});

	it("measures the same numbers on every replay", async () => {
		assert.deepEqual(await measured(), await measured());
	});
});
