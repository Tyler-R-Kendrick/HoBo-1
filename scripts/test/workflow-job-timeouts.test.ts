import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { relayIf, relayRunsOn } from "../checks/lint-actions.ts";
import { testRunner } from "./support/test-runner.ts";

const { describe, it } = await testRunner();

const root = join(import.meta.dirname, "..", "..");
const workflowDir = join(root, ".github", "workflows");
const laneDir = join(root, "scripts", "ci", "lanes");

const SCHEDULE_JOB_TIMEOUT = /^hobo-ci\.yml:main-gate$/;

type LongJob = Readonly<{ minutes: number; why: string }>;
const LONG_JOB_TIMEOUTS = new Map<string, LongJob>([
	[
		"pricing-ci.yml:pricing-gate",
		{
			minutes: 60,
			why: "A cold self-hosted runner spent sixteen minutes installing and exhausted forty minutes while building the pricing integration cone on 2026-12-04; the gate restores the pnpm store cache and does not run on merge groups, so sixty minutes covers cold setup and the bounded tests",
		},
	],
	[
		"hobo-ci.yml:main_workspace_tests",
		{
			minutes: 90,
			why: "RelayRunner runs the main workspace tests as one unsharded job, so every former shard's suites share one runner; the 80-minute test step and 90-minute job cover a cold install and Turbo cache restore before the whole workspace suite",
		},
	],
	[
		"release-hobo.yml:release-hobo-integration",
		{
			minutes: 40,
			why: "RelayRunner runs the release integration suites as one unsharded job instead of four shards; the 24-minute suite step and 40-minute job cover setup, the prerequisite build and all four former shards' suites",
		},
	],
	[
		"ci-deps-publish.yml:publish",
		{
			minutes: 40,
			why: "The publisher waits up to five minutes for other isolated jobs before building, and a fresh deps image for a changed lockfile took the rest of a 20-minute job and was cancelled before it could push, leaving main without the image its release jobs need",
		},
	],
	[
		"release-hobo.yml:release-contract",
		{
			minutes: 40,
			why: "Fleet runners without a shared pnpm store download every package from the registry; merge-group runs of this job hit 20 minutes three times in a row, and 40 minutes stays under the merge queue's 45-minute check timeout",
		},
	],
	[
		"release-hobo.yml:release-oci-build-tag",
		{
			minutes: 30,
			why: "Each image leg pulls the published deps layer before it builds; on fleet runners that pull ran past the 7-minute default budget and the 20-minute job, so the leg gets a 15-minute pull budget and the cold CLI job's 30 minutes",
		},
	],
	[
		"release-hobo.yml:release-oci-build-cli",
		{
			minutes: 30,
			why: "The cold CLI image includes a prerequisite build, live verification and artifact handoff; it exhausted 20 minutes just after its contract passed, while other image legs retain the standard limit",
		},
	],
	[
		"release-hobo.yml:release-oci-build-mcp",
		{
			minutes: 30,
			why: "On a GitHub-hosted runner the MCP leg loads the SDK and CLI layouts, copies the 2.3 GB CLI app again and gzips it into the containerd store; the CLI leg alone took 12 minutes to reach export in release run 47619175403",
		},
	],
	[
		"release-hobo.yml:release-pages",
		{
			minutes: 30,
			why: "Pages setup precedes a separately bounded 19-minute promotion step, so the whole job needs setup and cleanup time outside that budget",
		},
	],
	[
		"fleet-integration.yml:fleet-verify",
		{
			minutes: 60,
			why: "HoBo Fleet: one job provisions nats-server, the pinned iroh relay and the gVisor sandbox runtime (D58) on the self-hosted runner, then runs every fleet:verify outcome against them; the outcomes share that provisioning and only run on fleet/** pushes and on demand",
		},
	],
	[
		"fleet-integration.yml:fleet-integration-tests",
		{
			minutes: 45,
			why: "HoBo Fleet: the same sandbox, NATS and relay provisioning as fleet-verify, then every fleet *.integration.test.ts; splitting it would provision the sandbox runtime once per shard",
		},
	],
	[
		"fleet-enrollment.yml:strict-store",
		{
			minutes: 60,
			why: "A cold PR runner exhausted 40 minutes while installing dependencies and building the start-fence test closure; fleet enrollment does not run on merge groups, so 60 minutes allows the conformance tests to complete without extending merge-queue checks",
		},
	],
	[
		"pricing-ci.yml:aws-emulator",
		{
			minutes: 40,
			why: "Alchemy AWS simulator: a self-hosted runner without a shared pnpm store spends most of a 20-minute cap downloading the workspace, then the job is cancelled during the simulator build before test:aws-emulator runs. Warm runners still finish in a few minutes; 40 covers one cold install plus that build and the emulator lane",
		},
	],
	[
		"pricing-ci.yml:pricing-models",
		{
			minutes: 60,
			why: "The bounded IaC model suite runs many individually bounded model and mutation checks; two runs exhausted 20 minutes while still progressing on busy runners",
		},
	],
]);

const MERGE_QUEUE_CHECK_MINUTES = 45;
const LONG_LANE_TIMEOUTS = new Map<string, LongJob>([
	[
		"scripts-tests",
		{
			minutes: 40,
			why: "Cold merge-group script shards exhausted the 15-minute package build window while still making progress; the 25-minute build and 40-minute job allow setup, tests and cleanup while remaining under the merge queue's 45-minute check timeout",
		},
	],
	[
		"workspace-tests",
		{
			minutes: 40,
			why: "When a merge group cannot reuse its PR run it runs every shard, and on hobo-trunk pods without a warm Turbo cache the Workspace tests step ran past its 19 minutes on shards that a37 runners finish in 5 to 15; the step now has 30 minutes, and 40 for the job stays under the merge queue's 45-minute check timeout",
		},
	],
	[
		"pr-gate-validation",
		{
			minutes: 35,
			why: "Setup and plugin validation take about six minutes before the S0 gate set, whose own step window is 30 minutes; at 20 minutes a hobo-trunk pod cut the gate off mid-run in a fork pull request's merge group, and 35 minutes stays under the merge queue's 45-minute check timeout",
		},
	],
	[
		"state-machine-verification",
		{
			minutes: 35,
			why: "When a merge group cannot reuse its PR run, this job runs on a hobo-trunk pod where pnpm install alone took 13 minutes, and a 20-minute limit cancelled it in three merge groups in a row; 35 minutes stays under the merge queue's 45-minute check timeout",
		},
	],
	[
		"dev-cold-loop-gate",
		{
			minutes: 35,
			why: "Without src/draft the cold loop runs the CLI's dev-verb test, so the isolated run installs the workspace and builds @hobo/cli's dependencies offline before the 60-second boot it times; 20 minutes left no room for that build on a cold hobo-trunk pod",
		},
	],
	[
		"release-realize",
		{
			minutes: 40,
			why: "Fleet runners without a shared pnpm store download every package from the registry; merge-group runs of this job hit 20 minutes three times in a row, and 40 minutes stays under the merge queue's 45-minute check timeout",
		},
	],
	[
		"release-pages-browser-wit-smoke",
		{
			minutes: 45,
			why: "The Pages release proof requires a frozen cold install and forced browser-WIT componentization; measured cache restoration and installation can exhaust the standard budget before the proof begins",
		},
	],
	[
		"release-contract",
		{
			minutes: 40,
			why: "Fleet runners without a shared pnpm store download every package from the registry; merge-group runs of this job hit 20 minutes three times in a row, and 40 minutes stays under the merge queue's 45-minute check timeout",
		},
	],
	[
		"fleet-enrollment-strict-store",
		{
			minutes: 60,
			why: "A cold PR runner exhausted 40 minutes while installing dependencies and building the start-fence test closure; the lane does not run on merge groups, so 60 minutes allows the conformance tests to complete without extending merge-queue checks",
		},
	],
	[
		"aws-emulator",
		{
			minutes: 40,
			why: "Alchemy AWS simulator: a cold bucket spends most of a 20-minute cap on the workspace before the simulator build; warm runners still finish in a few minutes, and 40 covers one cold install plus that build and the emulator lane",
		},
	],
	[
		"pricing-models",
		{
			minutes: 60,
			why: "The bounded IaC model suite runs many individually bounded model and mutation checks; two runs exhausted 20 minutes while still progressing on busy runners",
		},
	],
	[
		"pricing-gate",
		{
			minutes: 60,
			why: "A cold self-hosted runner spent sixteen minutes installing and exhausted forty minutes while building the pricing integration cone on 2026-12-04; the lane does not run on merge groups, so sixty minutes covers cold setup and the bounded tests",
		},
	],
	[
		"pricing-release",
		{
			minutes: 40,
			why: "The lane runs the former contract, build and pack jobs one after another, whose limits were 10, 20 and 10 minutes",
		},
	],
]);

type LaneTimeout = Readonly<{
	id: string;
	events: readonly string[];
	timeout_minutes: number | undefined;
}>;

function laneTimeouts(): LaneTimeout[] {
	return readdirSync(laneDir)
		.filter((name) => name.endsWith(".json"))
		.map((name) => JSON.parse(readFileSync(join(laneDir, name), "utf8")));
}

function assertLaneTimeout(lane: LaneTimeout): void {
	const label = `lane ${lane.id}`;
	const minutes = lane.timeout_minutes;
	assert.ok(
		minutes !== undefined && Number.isInteger(minutes) && minutes > 0,
		`${label} needs an explicit whole timeout_minutes`,
	);
	const long = LONG_LANE_TIMEOUTS.get(lane.id);
	if (long === undefined) {
		assert.ok(minutes <= 20, `${label} timeout_minutes=${minutes} exceeds 20`);
		return;
	}
	assert.ok(long.why.length > 0, `${label} long timeout has no reason`);
	assert.ok(
		minutes <= long.minutes,
		`${label} timeout_minutes=${minutes} exceeds its documented ${long.minutes}`,
	);
	if (lane.events.some((event) => event.startsWith("merge_group")))
		assert.ok(
			minutes <= MERGE_QUEUE_CHECK_MINUTES,
			`${label} runs in merge groups, so it must stay within the queue's ${MERGE_QUEUE_CHECK_MINUTES}-minute check timeout`,
		);
}

function jobBlocks(text: string): { id: string; block: string }[] {
	const lines = text.replaceAll("\r\n", "\n").split("\n");
	const jobsIndex = lines.indexOf("jobs:");
	assert.notEqual(jobsIndex, -1, "missing jobs:");
	const starts = lines
		.map((line, index) => ({ line, index }))
		.filter(
			({ index, line }) =>
				index > jobsIndex && /^  [A-Za-z0-9_-]+:$/.test(line),
		)
		.map(({ line, index }) => ({
			id: line.slice(2, -1),
			index,
		}));
	return starts.map(({ id, index }, position) => ({
		id,
		block: lines
			.slice(index, starts[position + 1]?.index ?? lines.length)
			.join("\n"),
	}));
}

function jobTimeoutLine(block: string): string | undefined {
	const stepsIndex = block.indexOf("\n    steps:");
	const head = stepsIndex === -1 ? block : block.slice(0, stepsIndex);
	const match = head.match(/^    timeout-minutes:\s*(.*)$/m);
	return match?.[1]?.trim();
}

function numericLiteralsInExpression(expr: string): number[] {
	const out: number[] = [];
	for (const match of expr.matchAll(/\b(\d+)\b/g)) {
		out.push(Number(match[1]));
	}
	return out;
}

function assertJobTimeout(
	file: string,
	jobId: string,
	raw: string | undefined,
): void {
	const label = `${file} job ${jobId}`;
	assert.ok(raw !== undefined, `${label} missing timeout-minutes`);
	const long = LONG_JOB_TIMEOUTS.get(`${file}:${jobId}`);
	if (long !== undefined) {
		assert.ok(long.why.length > 0, `${label} long timeout has no reason`);
		assert.match(raw, /^\d+$/u, `${label} long timeout must be a number`);
		assert.ok(
			Number(raw) <= long.minutes,
			`${label} timeout-minutes=${raw} exceeds its documented ${long.minutes}`,
		);
		return;
	}
	if (/^\d+$/.test(raw)) {
		const minutes = Number(raw);
		assert.ok(
			minutes <= 20,
			`${label} timeout-minutes=${minutes} exceeds 20 (use schedule exception on main-gate only)`,
		);
		return;
	}
	const key = `${file}:${jobId}`;
	if (SCHEDULE_JOB_TIMEOUT.test(key)) {
		assert.match(
			raw,
			/github\.event_name == 'schedule' && 60 \|\| 20/u,
			`${label} must keep schedule 60 / default 20 branching`,
		);
		return;
	}
	for (const n of numericLiteralsInExpression(raw)) {
		assert.ok(n <= 20, `${label} expression mentions ${n} > 20: ${raw}`);
	}
}

describe("GitHub Actions job timeouts", () => {
	const files = readdirSync(workflowDir).filter((name) =>
		/\.ya?ml$/i.test(name),
	);
	assert.ok(files.length > 0, "expected workflow files");

	it("gives cold fleet conformance builds time without extending the merge queue", () => {
		const workflow = readFileSync(
			join(workflowDir, "fleet-enrollment.yml"),
			"utf8",
		);
		const job = jobBlocks(workflow).find(({ id }) => id === "strict-store");
		assert.ok(job);
		assert.match(job.block, /^    needs: \[relay-strict-store\]$/mu);
		assert.ok(
			job.block.includes(`    runs-on: ${relayRunsOn("relay-strict-store")}\n`),
		);
		assert.equal(jobTimeoutLine(job.block), "60");
		assert.doesNotMatch(workflow, /^  merge_group:/mu);
		assert.match(job.block, /uses: \$\/\.github\/actions\/pnpm-store/u);
		assert.match(job.block, /uses: \$\/\.github\/actions\/turbo-cache/u);
	});

	it("runs the fleet scorecard without installing the workspace", () => {
		const workflow = readFileSync(
			join(workflowDir, "fleet-enrollment.yml"),
			"utf8",
		);
		const job = jobBlocks(workflow).find(({ id }) => id === "scorecard");
		assert.ok(job);
		assert.match(job.block, /^    needs: \[relay-scorecard\]$/mu);
		assert.ok(
			job.block.includes(`    runs-on: ${relayRunsOn("relay-scorecard")}\n`),
		);
		assert.doesNotMatch(job.block, /pnpm install/u);
		assert.match(
			job.block,
			/node --experimental-strip-types --test test\/fleet-enrollment-scorecard\.eval\.test\.ts/u,
		);
	});

	it("runs fleet enrollment jobs on the runner their relay job chose", () => {
		const workflow = readFileSync(
			join(workflowDir, "fleet-enrollment.yml"),
			"utf8",
		);
		const jobs = jobBlocks(workflow);
		assert.equal(
			jobs.find(({ id }) => id === "route"),
			undefined,
		);
		for (const id of ["scorecard", "strict-store"]) {
			const relay = `relay-${id}`;
			const job = jobs.find((candidate) => candidate.id === id);
			const relayJob = jobs.find((candidate) => candidate.id === relay);
			assert.ok(job, id);
			assert.ok(relayJob, relay);
			assert.match(
				relayJob.block,
				/^    uses: relayrunner\/actions\/\.github\/workflows\/relay\.yml@[0-9a-f]{40}$/mu,
			);
			assert.ok(job.block.includes(`    if: ${relayIf(relay)}\n`), id);
			assert.ok(job.block.includes(`    runs-on: ${relayRunsOn(relay)}\n`), id);
		}
	});

	it("leaves bounded headroom for cold release image verification", () => {
		const release = readFileSync(join(workflowDir, "release-hobo.yml"), "utf8");
		const jobs = jobBlocks(release);
		const job = jobs.find(({ id }) => id === "release-oci-build-cli");
		assert.ok(job, "missing dedicated CLI image build job");
		const timeout = jobTimeoutLine(job.block);
		assert.equal(timeout, "30", "the cold CLI job needs extra time");
		const mcp = jobs.find((entry) => entry.id === "release-oci-build-mcp");
		assert.ok(mcp, "missing release-oci-build-mcp");
		assert.equal(
			jobTimeoutLine(mcp.block),
			"30",
			"the MCP job re-copies and compresses the CLI app on a hosted runner",
		);
		const tag = jobs.find((entry) => entry.id === "release-oci-build-tag");
		assert.ok(tag, "missing release-oci-build-tag");
		assert.equal(
			jobTimeoutLine(tag.block),
			"30",
			"image legs pull the deps layer first",
		);
		assert.match(tag.block, /HOBO_CI_DEPS_MATERIALIZE_BUDGET_MS: "900000"/u);
		assert.doesNotThrow(() =>
			assertJobTimeout("release-hobo.yml", job.id, timeout),
		);
		assert.doesNotThrow(() =>
			assertJobTimeout("release-hobo.yml", job.id, "30"),
		);
		assert.throws(() => assertJobTimeout("release-hobo.yml", job.id, "31"));
		assert.throws(() =>
			assertJobTimeout("release-hobo.yml", "release-oci-build-tag", "31"),
		);
	});

	it("leaves setup time outside the bounded Pages promotion step", () => {
		const release = readFileSync(join(workflowDir, "release-hobo.yml"), "utf8");
		const job = jobBlocks(release).find(({ id }) => id === "release-pages");
		assert.ok(job, "missing Pages publication job");
		const step = job.block.match(/\n {8}timeout-minutes: (\d+)\n/u);
		assert.ok(step, "missing Pages promotion step timeout");
		assert.ok(
			Number(jobTimeoutLine(job.block)) >= Number(step[1]) + 5,
			"Pages setup must not consume the promotion budget",
		);
		assert.doesNotThrow(() =>
			assertJobTimeout("release-hobo.yml", job.id, "30"),
		);
		assert.throws(() => assertJobTimeout("release-hobo.yml", job.id, "31"));
	});

	it("keeps the Pages release proof lane bounded to its documented budget", () => {
		const lane = laneTimeouts().find(
			({ id }) => id === "release-pages-browser-wit-smoke",
		);
		assert.ok(lane, "missing Pages release proof lane");
		assert.doesNotThrow(() => assertLaneTimeout(lane));
		assert.throws(
			() => assertLaneTimeout({ ...lane, timeout_minutes: 46 }),
			/exceeds its documented 45/,
		);
	});

	it("gives every lane an explicit bounded timeout and keeps merge-group lanes within the queue's check timeout", () => {
		const lanes = laneTimeouts();
		assert.ok(lanes.length > 0, "expected lanes");
		for (const lane of lanes) assertLaneTimeout(lane);
		assert.throws(
			() =>
				assertLaneTimeout({
					id: "unlisted",
					events: ["pull_request"],
					timeout_minutes: 21,
				}),
			/exceeds 20/,
		);
		assert.throws(
			() =>
				assertLaneTimeout({
					id: "workspace-tests",
					events: ["merge_group"],
					timeout_minutes: undefined,
				}),
			/explicit whole timeout_minutes/,
		);
	});

	it("bounds the lane bucket jobs by the planned lanes' timeouts", () => {
		const jobs = jobBlocks(
			readFileSync(join(workflowDir, "hobo-ci.yml"), "utf8"),
		);
		const timeout = (id: string) =>
			jobs
				.find((job) => job.id === id)
				?.block.match(/^      timeout:\s*(.*)$/mu)?.[1]
				?.trim();
		assert.equal(timeout("lanes"), "${{ matrix.bucket.timeout }}");
		assert.equal(
			timeout("lanes-privileged"),
			"${{ fromJSON(needs.route.outputs.lanes-privileged)[0].timeout }}",
		);
		const lane = jobBlocks(
			readFileSync(join(workflowDir, "lane-bucket.yml"), "utf8"),
		).find((job) => job.id === "lane");
		assert.equal(jobTimeoutLine(lane?.block ?? ""), "${{ inputs.timeout }}");
	});

	it("lists only long lanes that still exist", () => {
		const ids = new Set(laneTimeouts().map(({ id }) => id));
		for (const id of LONG_LANE_TIMEOUTS.keys())
			assert.ok(ids.has(id), `lane ${id} is not a lane any more`);
	});

	it("bounds the pricing model suite and preserves the default limit", () => {
		const workflow = readFileSync(join(workflowDir, "pricing-ci.yml"), "utf8");
		const job = jobBlocks(workflow).find(({ id }) => id === "pricing-models");
		assert.ok(job, "missing pricing model job");
		assert.equal(jobTimeoutLine(job.block), "60");
		assert.doesNotThrow(() => assertJobTimeout("pricing-ci.yml", job.id, "60"));
		assert.throws(() => assertJobTimeout("pricing-ci.yml", job.id, "61"));
		assert.throws(() => assertJobTimeout("pricing-ci.yml", "pricing", "21"));
	});

	it("gives the pricing integration gate a cold store cache and bounded setup time", () => {
		const workflow = readFileSync(join(workflowDir, "pricing-ci.yml"), "utf8");
		const job = jobBlocks(workflow).find(({ id }) => id === "pricing-gate");
		assert.ok(job);
		assert.equal(jobTimeoutLine(job.block), "60");
		assert.match(
			job.block,
			/uses: \$\/\.github\/actions\/pnpm-store\s+with:\s+cold-self-hosted-cache: "true"/u,
		);
		assert.doesNotMatch(workflow, /^  merge_group:/mu);
	});

	for (const file of files) {
		it(`${file} gives every job that runs steps an explicit timeout-minutes ≤20 (schedule exception on main-gate only, documented long jobs excepted)`, () => {
			const text = readFileSync(join(workflowDir, file), "utf8");
			const jobs = jobBlocks(text);
			assert.ok(jobs.length > 0, `${file} has no jobs`);
			for (const { id, block } of jobs) {
				if (/^ {4}uses: /mu.test(block)) {
					assert.equal(
						jobTimeoutLine(block),
						undefined,
						`${file} job ${id} calls a reusable workflow, which accepts no timeout-minutes`,
					);
					continue;
				}
				assertJobTimeout(file, id, jobTimeoutLine(block));
			}
		});
	}

	it("lists only long jobs that still exist", () => {
		for (const key of LONG_JOB_TIMEOUTS.keys()) {
			const [file = "", jobId = ""] = key.split(":");
			const text = readFileSync(join(workflowDir, file), "utf8");
			assert.ok(
				jobBlocks(text).some(({ id }) => id === jobId),
				`${key} is not a job any more`,
			);
		}
	});
});
