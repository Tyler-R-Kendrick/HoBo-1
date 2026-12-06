import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { describe, it } from "node:test";
import { parseFleetVerdict } from "../../packages/fleet/core/src/verdict-wire.ts";
import {
	ABSENT_SLIP_WHYS,
	askSlip,
	BURST_SECONDS,
	chooseRunner,
	confirmMergeGroupFabricFleet,
	DEFAULT_MAX_QUEUED,
	DEFAULT_MAX_WAIT_SECONDS,
	type ExternalCandidate,
	externalCandidates,
	externalPoolProvider,
	FAILED_AT_START_LIMIT,
	FAILED_AT_START_SECONDS,
	fleetLabelFor,
	fleetPoolRunners,
	githubReader,
	HOBO_CI_NODE_CPU_PERCENT_VARIABLE,
	HOBO_POOL_CPU_SATURATED_ABOVE_PERCENT,
	hasChosen,
	hoboPoolSaturation,
	idleRunnerOnPage,
	type JsonValue,
	type LabelLoad,
	labelLoad,
	lookupOrder,
	MAX_FINISHED_LOOKUPS,
	MAX_PROBE_LOOKUPS,
	MAX_RUN_LOOKUPS,
	main,
	mergeGroupTrunkHasIdleCapacity,
	NO_ROUTING_SLIP,
	observeQueue,
	PREPAID_EVIDENCE_MAX_AGE_MS,
	PROBE_POLL_SECONDS,
	PROBE_WAIT_SECONDS,
	PROBE_WORKFLOW_PATH,
	type PrBatchCapacityVerifier,
	type PrepaidObserver,
	parseNodeCpuPercent,
	parseRouteArgs,
	parseRouteMode,
	poolHealth,
	prepaidVerdict,
	probeRunIds,
	type QueueView,
	RECENT_PICKUP_SECONDS,
	type RouteDecision,
	rankExternalCapacity,
	refusingJobs,
	routeAnnotation,
	routeClass,
	routeRunner,
	routeSettings,
	runsJustAhead,
	type SeenJob,
	SLIP_REFUSAL_WHY,
	SLOW_PICKUP_MEMORY_SECONDS,
	STALE_WAIT_SECONDS,
	seenJobs,
	slowestFinishedRunIds,
	TRUNK_EVENTS,
	takingJobs,
	trafficSample,
	UNPROVEN_POOL_TRAFFIC_SHARE,
	unfinishedRunIds,
	workflowFile,
} from "../ci/route-runner.mts";

import {
	ROUTING_SLIP_READ_ATTEMPTS,
	ROUTING_SLIP_READ_TIMEOUT_MS,
	RUNNER_ROUTING_PATH,
	type RunnerRouting,
	readRunnerRouting,
} from "../ci/runner-routing.mts";

const AGENT37_OVERFLOW_RUNNER_LABEL = "hobo-agent37";
const NOW = Date.parse("2026-11-10T18:00:00Z");
const SAME_REPOSITORY_PULL: JsonValue = {
	pull_request: {
		base: { repo: { full_name: "Hobo-Labs/HoBo" } },
		head: { repo: { full_name: "Hobo-Labs/HoBo" } },
	},
};
const limits = {
	maxWaitSeconds: DEFAULT_MAX_WAIT_SECONDS,
	maxQueued: DEFAULT_MAX_QUEUED,
};
const waiting = (label: string, seconds: number, runId = 1): SeenJob => ({
	runId,
	labels: [label],
	createdAtMs: NOW - seconds * 1000,
});
/** A job a runner took `ago` seconds ago, after it had waited `waited` seconds. */
const taken = (label: string, waited: number, ago: number): SeenJob => ({
	runId: 1,
	labels: [label],
	createdAtMs: NOW - (ago + waited) * 1000,
	startedAtMs: NOW - ago * 1000,
});
/** Nothing waiting and nothing seen: a label no runner is known to serve. */
const idle: LabelLoad = {
	queued: 0,
	oldestWaitSeconds: 0,
	recentPickups: 0,
	slowestRecentPickupSeconds: 0,
};
/** Nothing waiting, and a runner took a job a moment ago without delay. */
const up: LabelLoad = { ...idle, recentPickups: 1 };
const decide = (overrides: Partial<Parameters<typeof routeRunner>[0]> = {}) =>
	routeRunner({
		mode: "auto",
		fleetLabel: "hobo",
		localEnrolled: false,
		limits,
		fleet: up,
		local: up,
		undecidedAhead: 0,
		...overrides,
	});

describe("the load on a label", () => {
	it("counts jobs asking for exactly that label and takes the oldest wait", () => {
		const jobs = [
			waiting("hobo", 40),
			waiting("hobo", 900),
			waiting("hobo-trunk", 5000),
			{ runId: 2, labels: ["hobo", "gpu"], createdAtMs: NOW - 9_000_000 },
		];
		assert.deepEqual(labelLoad(jobs, "hobo", NOW), {
			queued: 2,
			oldestWaitSeconds: 900,
			recentPickups: 0,
			slowestRecentPickupSeconds: 0,
		});
		assert.deepEqual(labelLoad(jobs, "hobo-local-host", NOW), idle);
	});

	it("matches the label whatever its case", () => {
		assert.equal(labelLoad([waiting("HoBo", 30)], "hobo", NOW).queued, 1);
	});

	it("ignores a job queued so long it was abandoned", () => {
		const jobs = [waiting("hobo", STALE_WAIT_SECONDS + 1), waiting("hobo", 10)];
		assert.deepEqual(labelLoad(jobs, "hobo", NOW), {
			queued: 1,
			oldestWaitSeconds: 10,
			recentPickups: 0,
			slowestRecentPickupSeconds: 0,
		});
	});

	it("remembers how long recently taken jobs waited, and forgets old ones", () => {
		const jobs = [
			taken("hobo", 20, 60),
			taken("hobo", 1500, 300),
			taken("hobo", 9000, SLOW_PICKUP_MEMORY_SECONDS + 1),
			taken("hobo-trunk", 4000, 10),
		];
		assert.deepEqual(labelLoad(jobs, "hobo", NOW), {
			queued: 0,
			oldestWaitSeconds: 0,
			recentPickups: 2,
			slowestRecentPickupSeconds: 1500,
		});
	});

	// What happened: a probe was picked up at once, a run was sent to the
	// fleet on that, and its jobs waited 17 minutes for runners.
	it("holds a slow pickup against a label for longer than a pickup counts for it", () => {
		const jobs = [
			taken("hobo", 1020, RECENT_PICKUP_SECONDS + 600),
			taken("hobo", 3, 30),
		];
		const load = labelLoad(jobs, "hobo", NOW);
		assert.deepEqual(load, {
			queued: 0,
			oldestWaitSeconds: 0,
			recentPickups: 1,
			slowestRecentPickupSeconds: 1020,
		});
		assert.equal(takingJobs(load, limits), false);
		// Once the slow pickup is past the memory, the quick one stands alone.
		const later = NOW + SLOW_PICKUP_MEMORY_SECONDS * 1000;
		assert.equal(
			labelLoad(
				[
					...jobs,
					{
						...taken("hobo", 2, 0),
						createdAtMs: later - 2000,
						startedAtMs: later,
					},
				],
				"hobo",
				later,
			).slowestRecentPickupSeconds,
			2,
		);
	});
});

describe("whether a backend is taking jobs", () => {
	it("is while a runner took a job recently and nothing is past a limit", () => {
		assert.equal(takingJobs(up, limits), true);
		assert.equal(
			takingJobs(
				{
					queued: DEFAULT_MAX_QUEUED - 1,
					oldestWaitSeconds: DEFAULT_MAX_WAIT_SECONDS - 1,
					recentPickups: 1,
					slowestRecentPickupSeconds: DEFAULT_MAX_WAIT_SECONDS - 1,
				},
				limits,
			),
			true,
		);
	});

	// What happened: the merge queue was rebuilt, ten runs chose in the same
	// second, each saw nothing waiting for the fleet, and all ten joined a
	// fleet that was taking minutes to pick a job up.
	it("is not on an empty queue alone: no runner has been seen to take a job", () => {
		assert.equal(takingJobs(idle, limits), false);
		assert.equal(refusingJobs(idle, limits), false);
	});

	it("is not once a job has waited past the limit", () => {
		assert.equal(
			takingJobs({ ...up, queued: 1, oldestWaitSeconds: 120 }, limits),
			false,
		);
	});

	// What happened: a queue emptied by cancelled runs refilled with eleven
	// jobs, the oldest 283 s old against a 300 s limit, and the next run joined it.
	it("is not once many jobs are waiting, however young the oldest is", () => {
		assert.equal(
			takingJobs(
				{ ...up, queued: DEFAULT_MAX_QUEUED + 7, oldestWaitSeconds: 30 },
				limits,
			),
			false,
		);
		assert.equal(
			takingJobs({ ...up, queued: DEFAULT_MAX_QUEUED }, limits),
			false,
		);
	});

	it("is not while it was recently slow to pick a job up, even with nothing waiting", () => {
		assert.equal(
			takingJobs({ ...up, slowestRecentPickupSeconds: 1500 }, limits),
			false,
		);
	});
});

describe("the routing decision", () => {
	it("stays on the fleet while it is taking jobs", () => {
		assert.deepEqual([decide().tier, decide().runner], ["fleet", "hobo"]);
	});

	it("goes to GitHub-hosted when the fleet is not taking jobs and no local box is enrolled", () => {
		const routed = decide({
			fleet: { ...idle, queued: 38, oldestWaitSeconds: 3600 },
		});
		assert.equal(routed.tier, "github");
		assert.equal(routed.runner, "ubuntu-24.04");
		assert.match(routed.reason, /38 waiting, the oldest for 3600 s/);
		assert.match(routed.reason, /no local box is enrolled/);
		assert.match(
			routed.reason,
			new RegExp(
				`limits are ${DEFAULT_MAX_WAIT_SECONDS} s and ${DEFAULT_MAX_QUEUED} waiting`,
			),
		);
	});

	it("sends no run to a fleet whose probe has waited 50 minutes, nor for the hour after a runner took it (#2027)", () => {
		const stalled = labelLoad(
			[taken("hobo", 5, 600), waiting("hobo", 50 * 60, 2)],
			"hobo",
			NOW,
		);
		assert.equal(decide({ fleet: stalled }).tier, "github");
		const lateTaken = labelLoad([taken("hobo", 50 * 60, 120)], "hobo", NOW);
		assert.equal(decide({ fleet: lateTaken }).tier, "github");
	});

	it("says so when the reason is a slow recent pickup", () => {
		const routed = decide({
			fleet: { ...up, slowestRecentPickupSeconds: 1500 },
		});
		assert.equal(routed.tier, "github");
		assert.match(
			routed.reason,
			/in the last 60 minutes took up to 1500 s to pick a job up/,
		);
	});

	it("goes to GitHub-hosted, and says why, when no runner has been seen on the fleet", () => {
		const routed = decide({ fleet: idle });
		assert.equal(routed.tier, "github");
		assert.match(
			routed.reason,
			/the fleet has nothing waiting, and has not been seen to pick a job up in the last 15 minutes/,
		);
	});

	it("leaves the self-hosted runners to a run that started just ahead and has not chosen", () => {
		const routed = decide({ localEnrolled: true, undecidedAhead: 2 });
		assert.equal(routed.tier, "github");
		assert.match(
			routed.reason,
			/2 run\(s\) started in the 60 s before this one and have not chosen a runner yet/,
		);
	});

	it("prefers an enrolled local box over GitHub-hosted", () => {
		const routed = decide({
			localEnrolled: true,
			fleet: { ...idle, queued: 4, oldestWaitSeconds: 900 },
		});
		assert.equal(routed.tier, "local");
		assert.equal(routed.runner, "hobo-local-host");
	});

	it("passes over a local box that is enrolled but not taking jobs", () => {
		const routed = decide({
			localEnrolled: true,
			fleet: { ...idle, queued: 4, oldestWaitSeconds: 900 },
			local: { ...idle, queued: 1, oldestWaitSeconds: 600 },
		});
		assert.equal(routed.tier, "github");
		assert.match(routed.reason, /the local box has 1 waiting/);
	});

	it("never asks an unenrolled local box, however idle its label looks", () => {
		const routed = decide({
			fleet: { ...idle, queued: 1, oldestWaitSeconds: 301 },
		});
		assert.equal(routed.tier, "github");
	});

	it("asks the fleet for the trunk label on trunk events", () => {
		assert.equal(decide({ fleetLabel: "hobo-trunk" }).runner, "hobo-trunk");
	});

	it("honours a pinned tier without looking at the queue", () => {
		const down = { ...idle, queued: 50, oldestWaitSeconds: 9000 };
		assert.equal(decide({ mode: "fleet", fleet: down }).runner, "hobo");
		assert.equal(decide({ mode: "github" }).runner, "ubuntu-24.04");
		assert.equal(decide({ mode: "local" }).runner, "hobo-local-host");
	});

	it("refuses unknown route modes", () => {
		assert.equal(parseRouteMode(undefined), "auto");
		assert.throws(() => parseRouteMode(""));
		assert.throws(() => parseRouteMode("hosted"));
		assert.equal(parseRouteMode(" github "), "github");
	});
});

const TEST_LABELS = {
	fleet: "hobo",
	trunk: "hobo-trunk",
	local: "hobo-local-host",
	github: "ubuntu-24.04",
	box: "hobo-box",
};

describe("the fleet label a run asks for", () => {
	it("is the committed trunk label for trunk events, the fleet label otherwise", () => {
		assert.equal(fleetLabelFor("pull_request", TEST_LABELS), "hobo");
		assert.equal(fleetLabelFor("schedule", TEST_LABELS), "hobo-trunk");
		assert.equal(fleetLabelFor("merge_group", TEST_LABELS), "hobo-trunk");
		assert.equal(fleetLabelFor("push", TEST_LABELS), "hobo-trunk");
		const labels = {
			...TEST_LABELS,
			fleet: "acme",
			trunk: "acme-trunk",
		};
		assert.equal(fleetLabelFor("push", labels), "acme-trunk");
		assert.equal(fleetLabelFor("pull_request", labels), "acme");
	});
});

describe("the run's slip class", () => {
	const pullRequest = (head: string | null, base: string) => ({
		pull_request: {
			head: { repo: head === null ? null : { full_name: head } },
			base: { repo: { full_name: base } },
		},
	});
	it("requires matching pull-request repositories and fails closed without them", () => {
		for (const event of TRUNK_EVENTS)
			assert.equal(routeClass(event, undefined), "trunk", event);
		for (const event of [
			"pull_request",
			"pull_request_target",
			"merge_group",
		]) {
			assert.equal(
				routeClass(event, pullRequest("Hobo-Labs/HoBo", "hobo-labs/hobo")),
				"pr",
				event,
			);
			assert.equal(
				routeClass(event, pullRequest("someone/HoBo", "Hobo-Labs/HoBo")),
				"fork",
				event,
			);
			assert.equal(
				routeClass(event, pullRequest(null, "Hobo-Labs/HoBo")),
				"fork",
				event,
			);
		}
		assert.equal(routeClass("schedule", undefined), "trunk");
		for (const event of ["pull_request", "pull_request_target"])
			for (const payload of [undefined, {}, { pull_request: {} }])
				assert.equal(routeClass(event, payload), "fork");
	});
});

describe("what this run chose, as arguments", () => {
	it("reads --route, --include-own-run and --attested, in either form", () => {
		assert.deepEqual(parseRouteArgs([]), {
			route: "auto",
			includeOwnRun: false,
			attested: false,
		});
		assert.deepEqual(
			parseRouteArgs([
				"--route",
				"github",
				"--include-own-run=true",
				"--attested",
				"true",
			]),
			{ route: "github", includeOwnRun: true, attested: true },
		);
		assert.throws(
			() => parseRouteArgs(["--route", "hosted"]),
			/unknown runner route/u,
		);
		assert.equal(parseRouteArgs(["--attested", "yes"]).attested, false);
	});
	it("refuses anything else, so the action's fallback says the script did not run", () => {
		assert.throws(
			() => parseRouteArgs(["--mode", "fleet"]),
			/unknown argument/,
		);
		assert.throws(() => parseRouteArgs(["--route"]), /needs a value/);
	});
});

/** The routing slip fixtures `packages/ci-gh-actions` holds valid. */
const slipFixture = (name: string): JsonValue =>
	JSON.parse(
		readFileSync(
			new URL(
				`../../packages/providers/ci/gh-actions/data-models/fixtures/valid/${name}`,
				import.meta.url,
			),
			"utf8",
		),
	);
/** A minute after the fixtures' slips were issued: they are current. */
const SLIP_NOW = Date.parse("2026-11-13T16:01:00.000Z");
const OPEN_SLIP = JSON.stringify(slipFixture("routing-slip.json"));
const _REFUSED_SLIP = JSON.stringify(slipFixture("routing-slip-refused.json"));
const SLIP_SHA = "5".repeat(40);
/**
 * GitHub's Git API with the slip's commit behind `refs/hobo/routing-slip`, or
 * no such ref when `message` is undefined. Records every URL it was asked.
 */
const slipApi =
	(
		message: string | undefined,
		asked: string[] = [],
		headers: Headers[] = [],
	): typeof fetch =>
	async (url, init) => {
		asked.push(String(url));
		headers.push(new Headers(init?.headers));
		if (String(url).endsWith("/git/ref/hobo/routing-slip"))
			return message === undefined
				? Response.json({ message: "Not Found" }, { status: 404 })
				: Response.json({
						ref: "refs/hobo/routing-slip",
						object: { type: "commit", sha: SLIP_SHA },
					});
		if (String(url).endsWith(`/git/commits/${SLIP_SHA}`))
			return Response.json({ sha: SLIP_SHA, message });
		return Response.json({ message: "unexpected" }, { status: 500 });
	};
const COMMITTED = readFileSync(
	new URL("../../.hobo/ci.json", import.meta.url),
	"utf8",
);
/** `.hobo/ci.json` with its `runnerRouting` changed. */
const withRouting = (
	change: (
		routing: { -readonly [K in keyof RunnerRouting]: RunnerRouting[K] },
	) => void,
) => {
	const project = JSON.parse(COMMITTED);
	change(project.runnerRouting);
	return JSON.stringify(project);
};

describe("the routing slip", () => {
	const ask = (
		message: string | undefined,
		routeClassName: "pr" | "fork" | "trunk" = "pr",
		overrides: { repository?: string; nowMs?: number } = {},
	) =>
		askSlip({
			apiUrl: "https://api.github.test/",
			repository: overrides.repository ?? "Hobo-Labs/HoBo",
			token: "job-token",
			labels: TEST_LABELS,
			routeClass: routeClassName,
			nowMs: () => overrides.nowMs ?? SLIP_NOW,
			fetch: slipApi(message),
		});

	it("is read with two GET calls and the job's own token, and none at all when absent", async () => {
		const asked: string[] = [];
		const headers: Headers[] = [];
		await askSlip({
			apiUrl: "https://api.github.test",
			repository: "Hobo-Labs/HoBo",
			token: "job-token",
			labels: TEST_LABELS,
			routeClass: "pr",
			nowMs: () => SLIP_NOW,
			fetch: slipApi(OPEN_SLIP, asked, headers),
		});
		assert.deepEqual(asked, [
			"https://api.github.test/repos/Hobo-Labs/HoBo/git/ref/hobo/routing-slip",
			`https://api.github.test/repos/Hobo-Labs/HoBo/git/commits/${SLIP_SHA}`,
		]);
		for (const header of headers)
			assert.equal(header.get("authorization"), "Bearer job-token");
		assert.deepEqual(await ask(undefined), {
			ok: false,
			why: NO_ROUTING_SLIP,
		});
	});

	it("is never used expired, for another repository, naming a label the policy does not allow, or malformed", async () => {
		/** The fields of the slip's wire record these cases change. */
		type SlipRecord = {
			version: number;
			extra?: boolean;
			classes: { pr: { runner: string; tier: string; reason: string } };
		};
		const slip = (change: (record: SlipRecord) => void) => {
			const record = JSON.parse(OPEN_SLIP);
			change(record);
			return JSON.stringify(record);
		};
		assert.deepEqual(
			await ask(OPEN_SLIP, "pr", { nowMs: SLIP_NOW + 600_000 }),
			{
				ok: false,
				why: "slip expired",
			},
		);
		assert.deepEqual(await ask(OPEN_SLIP, "pr", { repository: "acme/app" }), {
			ok: false,
			why: "slip names another repository",
		});
		assert.deepEqual(
			await ask(
				slip((record) => {
					record.classes.pr = {
						runner: "attacker-box",
						tier: "fleet",
						reason: "fleet-open",
					};
				}),
			),
			{ ok: false, why: "slip names a label not in runnerRouting.labels" },
		);
		for (const message of [
			"not json",
			slip((record) => {
				record.version = 2;
			}),
			slip((record) => {
				record.extra = true;
			}),
		])
			assert.deepEqual(await ask(message), {
				ok: false,
				why: "slip malformed",
			});
	});

	it("adds at most the three-second limit when GitHub does not answer (M3)", async () => {
		// A GitHub API that never answers: only the read's own limit ends the wait.
		const hanging: typeof fetch = (_url, init) =>
			new Promise((_resolve, reject) => {
				const heldOpen = setInterval(() => {}, 1_000);
				init?.signal?.addEventListener("abort", () => {
					clearInterval(heldOpen);
					reject(init.signal?.reason);
				});
			});
		const startedMs = performance.now();
		const reading = await askSlip({
			apiUrl: "https://api.github.test",
			repository: "Hobo-Labs/HoBo",
			token: "job-token",
			labels: TEST_LABELS,
			routeClass: "pr",
			nowMs: () => SLIP_NOW,
			fetch: hanging,
		});
		const tookMs = performance.now() - startedMs;
		assert.deepEqual(reading, {
			ok: false,
			why: "the routing slip was not read in time",
		});
		assert.equal(ROUTING_SLIP_READ_TIMEOUT_MS, 3_000);
		assert.ok(tookMs < ROUTING_SLIP_READ_TIMEOUT_MS + 500, `took ${tookMs} ms`);
	});

	it("reads an API failure as no slip, and says which", async () => {
		const failing: typeof fetch = async () =>
			Response.json({ message: "boom" }, { status: 502 });
		assert.deepEqual(
			await askSlip({
				apiUrl: "https://api.github.test",
				repository: "Hobo-Labs/HoBo",
				token: "",
				labels: TEST_LABELS,
				routeClass: "pr",
				nowMs: () => SLIP_NOW,
				fetch: failing,
			}),
			{ ok: false, why: "the routing slip could not be read (HTTP 502)" },
		);
	});

	const flaky = (
		failures: ReadonlyMap<string, readonly (Response | Error)[]>,
		asked: string[] = [],
	): typeof fetch => {
		const served = slipApi(OPEN_SLIP);
		const left = new Map(
			[...failures].map(([suffix, answers]) => [suffix, [...answers]]),
		);
		return async (url, init) => {
			asked.push(String(url));
			for (const [suffix, answers] of left)
				if (String(url).endsWith(suffix) && answers.length > 0) {
					const answer = answers.shift();
					if (answer instanceof Error) throw answer;
					if (answer) return answer;
				}
			return served(url, init);
		};
	};
	const askThrough = (get: typeof fetch) =>
		askSlip({
			apiUrl: "https://api.github.test",
			repository: "Hobo-Labs/HoBo",
			token: "job-token",
			labels: TEST_LABELS,
			routeClass: "trunk",
			nowMs: () => SLIP_NOW,
			fetch: get,
		});
	const unavailable = (headers: Record<string, string> = {}) =>
		Response.json({ message: "Service Unavailable" }, { status: 503, headers });

	it("reads the slip when GitHub answers 503 once at either call (#1975)", async () => {
		for (const suffix of [
			"/git/ref/hobo/routing-slip",
			`/git/commits/${SLIP_SHA}`,
		]) {
			const asked: string[] = [];
			const reading = await askThrough(
				flaky(new Map([[suffix, [unavailable()]]]), asked),
			);
			assert.ok(reading.ok, `a 503 at ${suffix} lost the verdict`);
			assert.equal(reading.decision.runner, "hobo-trunk");
			assert.equal(asked.filter((url) => url.endsWith(suffix)).length, 2);
		}
	});

	it("waits the Retry-After GitHub gives when it fits the three seconds, and no longer", async () => {
		const startedMs = performance.now();
		const reading = await askThrough(
			flaky(
				new Map([
					["/git/ref/hobo/routing-slip", [unavailable({ "retry-after": "1" })]],
				]),
			),
		);
		const tookMs = performance.now() - startedMs;
		assert.ok(reading.ok);
		assert.ok(tookMs >= 900, `took ${tookMs} ms`);
		const asked: string[] = [];
		const late = await askThrough(
			flaky(
				new Map([
					[
						"/git/ref/hobo/routing-slip",
						[unavailable({ "retry-after": "120" })],
					],
				]),
				asked,
			),
		);
		assert.deepEqual(late, {
			ok: false,
			why: "the routing slip could not be read (HTTP 503)",
		});
		assert.equal(asked.length, 1);
	});

	it("retries a dropped connection and 5xx or 429 answers, never a 4xx answer", async () => {
		const dropped = await askThrough(
			flaky(
				new Map([
					["/git/ref/hobo/routing-slip", [new TypeError("fetch failed")]],
				]),
			),
		);
		assert.ok(dropped.ok);
		for (const status of [429, 500, 502, 504]) {
			const reading = await askThrough(
				flaky(
					new Map([
						[
							"/git/ref/hobo/routing-slip",
							[Response.json({ message: "busy" }, { status })],
						],
					]),
				),
			);
			assert.ok(reading.ok, `HTTP ${status} was not retried`);
		}
		for (const status of [401, 403, 422]) {
			const asked: string[] = [];
			assert.deepEqual(
				await askThrough(
					flaky(
						new Map([
							[
								"/git/ref/hobo/routing-slip",
								[Response.json({ message: "no" }, { status })],
							],
						]),
						asked,
					),
				),
				{
					ok: false,
					why: `the routing slip could not be read (HTTP ${status})`,
				},
			);
			assert.equal(asked.length, 1);
		}
	});

	it("stops after three tries at a GitHub API that keeps answering 503", async () => {
		const asked: string[] = [];
		const startedMs = performance.now();
		const reading = await askThrough(async (url) => {
			asked.push(String(url));
			return unavailable();
		});
		const tookMs = performance.now() - startedMs;
		assert.deepEqual(reading, {
			ok: false,
			why: "the routing slip could not be read (HTTP 503)",
		});
		assert.equal(asked.length, ROUTING_SLIP_READ_ATTEMPTS);
		assert.ok(tookMs < ROUTING_SLIP_READ_TIMEOUT_MS, `took ${tookMs} ms`);
	});
});

describe("reading GitHub's queue", () => {
	const runsPage = {
		workflow_runs: [
			{ id: 30, status: "queued" },
			{ id: 10, status: "in_progress" },
			{ id: 20, status: "completed" },
			{ id: 40, status: "pending" },
			{ id: 7, status: "queued" },
		],
	};
	const at = (secondsAgo: number) =>
		new Date(NOW - secondsAgo * 1000).toISOString();
	const jobsPage = (runId: number, waited: number, label = "hobo") => ({
		jobs: [
			{
				run_id: runId,
				status: "queued",
				labels: [label],
				created_at: at(waited),
			},
		],
	});

	it("takes unfinished runs oldest first and leaves out this run", () => {
		assert.deepEqual(unfinishedRunIds(runsPage, 7), [10, 30, 40]);
		assert.deepEqual(unfinishedRunIds({ message: "Not Found" }, 7), []);
	});

	it("reads the oldest and the newest runs alternately", () => {
		assert.deepEqual(lookupOrder([1, 2, 3, 4, 5]), [1, 5, 2, 4, 3]);
		assert.deepEqual(lookupOrder([1, 2]), [1, 2]);
		assert.deepEqual(lookupOrder([]), []);
	});

	it("keeps queued jobs and jobs a runner took, with their times", () => {
		const page = {
			jobs: [
				{ run_id: 9, status: "queued", labels: ["hobo"], created_at: at(60) },
				{
					run_id: 9,
					status: "in_progress",
					labels: ["hobo"],
					runner_name: "hobo-1",
					created_at: at(400),
					started_at: at(100),
				},
				{
					run_id: 9,
					status: "completed",
					labels: ["hobo"],
					runner_name: "hobo-2",
					created_at: at(900),
					started_at: at(880),
				},
				// Skipped before it ran: no runner, so it says nothing.
				{
					run_id: 9,
					status: "completed",
					labels: ["hobo"],
					runner_name: "",
					created_at: at(50),
					started_at: at(50),
				},
				{ run_id: 9, status: "queued", labels: ["hobo"] },
				{
					run_id: 9,
					labels: ["hobo"],
					runner_name: "hobo-3",
					created_at: at(40),
					started_at: at(30),
				},
				"junk",
			],
		};
		assert.deepEqual(seenJobs(page), [
			waiting("hobo", 60, 9),
			{ ...taken("hobo", 300, 100), runId: 9 },
			{ ...taken("hobo", 20, 880), runId: 9, finished: true },
			{ ...taken("hobo", 10, 30), runId: 9 },
		]);
	});

	it("stops reading once the label is seen not taking jobs", async () => {
		const paths: string[] = [];
		const { jobs } = await observeQueue({
			read: async (path) => {
				paths.push(path);
				if (path.includes("/jobs")) return jobsPage(10, 4000);
				return runsPage;
			},
			repository: "acme/app",
			ownRunId: 7,
			labels: ["hobo"],
			limits,
			nowMs: NOW,
		});
		assert.equal(paths.length, 4);
		assert.equal(paths[0], "/repos/acme/app/actions/runs?per_page=100");
		assert.equal(
			paths[1],
			"/repos/acme/app/actions/workflows/fleet-probe.yml/runs?per_page=3",
		);
		assert.equal(
			paths[2],
			"/repos/acme/app/actions/workflows/fleet-probe.yml/runs?status=queued&per_page=3",
		);
		assert.match(paths[3] ?? "", /\/actions\/runs\/10\/jobs/);
		assert.equal(labelLoad(jobs, "hobo", NOW).oldestWaitSeconds, 4000);
	});

	it("can exhaust the bounded lookups after refusal without changing the default", async () => {
		const read = async (path: string): Promise<JsonValue> => {
			if (!path.includes("/jobs")) return runsPage;
			if (path.includes("/runs/40/"))
				return {
					jobs: [
						{
							run_id: 40,
							status: "completed",
							labels: ["self-hosted", "hobo"],
							runner_name: "runner",
							created_at: at(10),
							started_at: at(8),
						},
					],
				};
			return jobsPage(10, 4000);
		};
		const observe = (exhaustLookups: boolean) =>
			observeQueue({
				read,
				repository: "acme/app",
				ownRunId: 7,
				labels: ["hobo"],
				limits,
				nowMs: NOW,
				exhaustLookups,
			});
		assert.equal(
			(await observe(false)).jobs.some((job) => job.labels.length > 1),
			false,
		);
		assert.equal(
			(await observe(true)).jobs.some((job) => job.labels.length > 1),
			true,
		);
	});

	it("stops once enough jobs are waiting, though none has waited long", async () => {
		const many = {
			workflow_runs: Array.from({ length: 40 }, (_, index) => ({
				id: index + 100,
				status: "queued",
			})),
		};
		const jobsPerRun = Math.ceil(DEFAULT_MAX_QUEUED / 4);
		let jobLists = 0;
		const { jobs } = await observeQueue({
			read: async (path) => {
				if (!path.includes("/jobs")) return many;
				jobLists += 1;
				return {
					jobs: Array.from({ length: jobsPerRun }, () => ({
						run_id: 100,
						status: "queued",
						labels: ["hobo"],
						created_at: at(20),
					})),
				};
			},
			repository: "acme/app",
			ownRunId: 1,
			labels: ["hobo"],
			limits,
			nowMs: NOW,
		});
		const expectedRuns = Math.ceil(DEFAULT_MAX_QUEUED / jobsPerRun);
		assert.equal(jobLists, expectedRuns);
		assert.ok(jobLists < MAX_RUN_LOOKUPS);
		assert.equal(
			labelLoad(jobs, "hobo", NOW).queued,
			expectedRuns * jobsPerRun,
		);
	});

	it("reads a bounded number of runs when the label is quiet", async () => {
		const many = {
			workflow_runs: Array.from({ length: 40 }, (_, index) => ({
				id: index + 100,
				status: "queued",
			})),
		};
		let jobLists = 0;
		await observeQueue({
			read: async (path) => {
				if (!path.includes("/jobs")) return many;
				jobLists += 1;
				return jobsPage(100, 20, "ubuntu-24.04");
			},
			repository: "acme/app",
			ownRunId: 1,
			labels: ["hobo"],
			limits,
			nowMs: NOW,
		});
		assert.equal(jobLists, MAX_RUN_LOOKUPS);
	});

	const probePage = {
		workflow_runs: [
			{
				id: 50,
				status: "in_progress",
				created_at: at(5),
				path: ".github/workflows/hobo-ci.yml",
				head_sha: "50",
			},
			{
				id: 49,
				status: "queued",
				created_at: at(20),
				path: ".github/workflows/hobo-ci.yml",
				head_sha: "49",
			},
			{ id: 48, status: "queued", path: PROBE_WORKFLOW_PATH },
			{
				id: 47,
				status: "in_progress",
				created_at: at(BURST_SECONDS + 30),
				path: ".github/workflows/hobo-ci.yml",
				head_sha: "47",
			},
			{ id: 46, status: "completed", path: PROBE_WORKFLOW_PATH },
			{
				id: 45,
				status: "completed",
				created_at: at(10),
				path: ".github/workflows/hobo-ci.yml",
				head_sha: "45",
			},
			{ id: 44, status: "completed", path: PROBE_WORKFLOW_PATH },
			{ id: 43, status: "completed", path: PROBE_WORKFLOW_PATH },
			{
				id: 51,
				status: "queued",
				created_at: at(2),
				path: ".github/workflows/hobo-ci.yml",
				head_sha: "51",
			},
		],
	};

	it("takes the newest probe runs, finished or not, and keeps them out of the rest", () => {
		assert.equal(MAX_PROBE_LOOKUPS, 3);
		assert.deepEqual(probeRunIds(probePage), [48, 46, 44]);
		assert.deepEqual(unfinishedRunIds(probePage, 50), [47, 49, 51]);
	});

	it("skips probe runs that probed nothing when picking the newest", () => {
		const page = {
			workflow_runs: [
				{
					id: 60,
					status: "completed",
					conclusion: "skipped",
					path: PROBE_WORKFLOW_PATH,
				},
				{ id: 59, status: "in_progress", path: PROBE_WORKFLOW_PATH },
				{
					id: 58,
					status: "completed",
					conclusion: "skipped",
					path: PROBE_WORKFLOW_PATH,
				},
				{
					id: 57,
					status: "completed",
					conclusion: "cancelled",
					path: PROBE_WORKFLOW_PATH,
				},
				{
					id: 56,
					status: "completed",
					conclusion: "skipped",
					path: PROBE_WORKFLOW_PATH,
				},
				{
					id: 55,
					status: "completed",
					conclusion: "success",
					path: PROBE_WORKFLOW_PATH,
				},
			],
		};
		assert.deepEqual(probeRunIds(page), [59, 57, 55]);
	});

	it("finds the unfinished runs that started just ahead of this one", () => {
		// 51 started after it, 47 too long before it, 45 has finished.
		assert.deepEqual(runsJustAhead(probePage, 50, NOW), [49]);
		assert.deepEqual(runsJustAhead(probePage, 51, NOW), [50, 49]);
		// A run missing from the page is measured from now.
		assert.deepEqual(runsJustAhead(probePage, 52, NOW), [51, 50, 49]);
	});

	it("leaves same-commit siblings and unrouted workflows out of the burst", () => {
		const own = {
			id: 50,
			status: "in_progress",
			created_at: at(0),
			path: ".github/workflows/hobo-ci.yml",
			head_sha: "S",
		};
		const siblings = (
			[
				[49, ".github/workflows/release-hobo.yml"],
				[48, ".github/workflows/actions-lock.yml"],
				[47, ".github/workflows/release-integration.yml"],
			] as const
		).map(([id, path], index) => ({
			id,
			status: "queued",
			created_at: at(index + 1),
			path,
			head_sha: "S",
		}));
		assert.deepEqual(
			runsJustAhead({ workflow_runs: [own, ...siblings] }, 50, NOW),
			[],
		);
		const otherCommit = {
			id: 46,
			status: "queued",
			created_at: at(4),
			path: ".github/workflows/hobo-ci.yml",
			head_sha: "T",
		};
		assert.deepEqual(
			runsJustAhead(
				{ workflow_runs: [own, ...siblings, otherCommit] },
				50,
				NOW,
			),
			[46],
		);
		assert.deepEqual(
			runsJustAhead(
				{
					workflow_runs: [
						own,
						{
							...otherCommit,
							path: ".github/workflows/app-credentials.yml",
						},
					],
				},
				50,
				NOW,
			),
			[],
		);
	});

	it("picks the finished runs that took longest, within the slow-pickup memory", () => {
		const finished = (id: number, started: number, ended: number) => ({
			id,
			status: "completed",
			created_at: at(started),
			updated_at: at(ended),
		});
		const page = {
			workflow_runs: [
				finished(1, 600, 120), // 8 minutes
				finished(2, 2400, 300), // 35 minutes: a run something held up
				finished(3, 700, 100), // 10 minutes
				finished(4, 900, 60), // 14 minutes
				finished(5, 500, 400), // short
				// Finished before the memory began, however long it took.
				finished(
					6,
					3 * SLOW_PICKUP_MEMORY_SECONDS,
					SLOW_PICKUP_MEMORY_SECONDS + 5,
				),
				{ ...finished(7, 5000, 10), path: PROBE_WORKFLOW_PATH },
				{
					id: 8,
					status: "in_progress",
					created_at: at(4000),
					updated_at: at(5),
				},
				{ id: 9, status: "completed", created_at: at(4000) },
			],
		};
		assert.equal(MAX_FINISHED_LOOKUPS, 3);
		assert.deepEqual(slowestFinishedRunIds(page, 99, NOW), [2, 4, 3]);
		assert.deepEqual(slowestFinishedRunIds(page, 2, NOW), [4, 3, 1]);
		assert.deepEqual(
			slowestFinishedRunIds({ message: "Not Found" }, 1, NOW),
			[],
		);
	});

	it("finds a slow pickup in a run that has already finished", async () => {
		const read: number[] = [];
		const view = await observeQueue({
			read: async (path) => {
				const runId = Number(/runs\/(\d+)\/jobs/.exec(path)?.[1]);
				if (Number.isNaN(runId))
					return {
						workflow_runs: [
							{
								id: 20,
								status: "completed",
								created_at: at(2400),
								updated_at: at(600),
							},
							{ id: 30, status: "completed", path: PROBE_WORKFLOW_PATH },
						],
					};
				read.push(runId);
				// The probe was taken at once; the real run's job waited 17 minutes.
				const waited = runId === 30 ? 3 : 1020;
				const ago = runId === 30 ? 30 : 1200;
				return {
					jobs: [
						{
							run_id: runId,
							status: "completed",
							labels: ["hobo"],
							runner_name: "hobo-1",
							created_at: at(ago + waited),
							started_at: at(ago),
						},
					],
				};
			},
			repository: "acme/app",
			ownRunId: 40,
			labels: ["hobo"],
			limits,
			nowMs: NOW,
		});
		assert.deepEqual(read, [30, 20]);
		const load = labelLoad(view.jobs, "hobo", NOW);
		assert.equal(load.recentPickups, 1);
		assert.equal(load.slowestRecentPickupSeconds, 1020);
		assert.equal(takingJobs(load, limits), false);
	});

	it("takes a run to have chosen once one of its jobs has finished", () => {
		assert.equal(hasChosen({ jobs: [{ status: "in_progress" }] }), false);
		assert.equal(hasChosen({ jobs: [] }), false);
		assert.equal(
			hasChosen({ jobs: [{ status: "completed" }, { status: "queued" }] }),
			true,
		);
	});

	it("reads the probe runs first, then the runs just ahead, and counts those that have not chosen", async () => {
		const read: number[] = [];
		const pickedUp = (runId: number) => ({
			jobs: [
				{
					run_id: runId,
					status: "completed",
					labels: ["hobo"],
					runner_name: "hobo-1",
					created_at: at(65),
					started_at: at(60),
				},
			],
		});
		const view = await observeQueue({
			read: async (path) => {
				const runId = Number(/runs\/(\d+)\/jobs/.exec(path)?.[1]);
				if (Number.isNaN(runId)) return probePage;
				read.push(runId);
				if (runId === 46) return pickedUp(46);
				// 49 has finished its route job; 50 is still on it.
				if (runId === 49) return { jobs: [{ status: "completed" }] };
				return { jobs: [{ status: "in_progress" }] };
			},
			repository: "acme/app",
			ownRunId: 51,
			labels: ["hobo"],
			limits,
			nowMs: NOW,
		});
		assert.deepEqual(read, [48, 46, 44, 50, 49, 47]);
		assert.equal(view.undecidedAhead, 1);
		assert.equal(view.probeUnderway, true);
		const load = labelLoad(view.jobs, "hobo", NOW);
		assert.equal(load.recentPickups, 1);
		assert.equal(takingJobs(load, limits), true);
	});

	it("counts a run just ahead as not having chosen when there was no lookup left for it", async () => {
		const crowd = {
			workflow_runs: Array.from({ length: 12 }, (_, index) => ({
				id: index + 100,
				status: "queued",
				created_at: at(10),
				path: ".github/workflows/hobo-ci.yml",
				head_sha: String(index),
			})),
		};
		const view = await observeQueue({
			read: async (path) =>
				path.includes("/jobs") ? { jobs: [{ status: "completed" }] } : crowd,
			repository: "acme/app",
			ownRunId: 111,
			labels: ["hobo"],
			limits,
			nowMs: NOW,
		});
		assert.equal(view.undecidedAhead, 11 - MAX_RUN_LOOKUPS);
	});
});

describe("waiting for the probe", () => {
	/** Plays out a list of queue views, one per look, on a clock only `sleep` moves. */
	const choose = async (
		views: readonly QueueView[],
		overrides: {
			localEnrolled?: boolean;
		} = {},
	) => {
		let clock = NOW;
		let looks = 0;
		const decision = await chooseRunner({
			observe: async () => {
				const view = views[Math.min(looks, views.length - 1)];
				looks += 1;
				assert.ok(view);
				return view;
			},
			now: () => clock,
			sleep: async (wait) => {
				clock += wait * 1000;
			},
			mode: "auto",
			fleetLabel: "hobo",
			localEnrolled: overrides.localEnrolled ?? false,
			limits,
		});
		return { decision, looks, waited: (clock - NOW) / 1000 };
	};
	const quiet = { jobs: [], undecidedAhead: 0, probeUnderway: false };
	const probing = { ...quiet, probeUnderway: true };
	// `taken` is relative to NOW; the clock has moved on by the time it is seen.
	const answered = { ...probing, jobs: [taken("hobo", 12, -20)] };

	it("decides at once when the fleet has been seen taking jobs", async () => {
		const seen = await choose([{ ...quiet, jobs: [taken("hobo", 5, 60)] }]);
		assert.deepEqual([seen.decision.tier, seen.looks], ["fleet", 1]);
	});

	it("decides at once when nothing is known and no probe is under way", async () => {
		const seen = await choose([quiet]);
		assert.deepEqual(
			[seen.decision.tier, seen.looks, seen.waited],
			["github", 1, 0],
		);
	});

	it("uses the fleet once the probe is picked up", async () => {
		const seen = await choose([probing, probing, answered]);
		assert.equal(seen.decision.tier, "fleet");
		assert.equal(seen.waited, 2 * PROBE_POLL_SECONDS);
	});

	it("gives up after the wait and says how long it waited", async () => {
		const seen = await choose([probing]);
		assert.equal(seen.decision.tier, "github");
		assert.equal(seen.waited, PROBE_WAIT_SECONDS);
		assert.match(
			seen.decision.reason,
			/waited 60 s for the probe to be picked up/,
		);
	});

	it("does not wait on a fleet that is refusing jobs", async () => {
		const seen = await choose([
			{ ...probing, jobs: [waiting("hobo", 900), waiting("hobo", 10)] },
		]);
		assert.deepEqual([seen.decision.tier, seen.waited], ["github", 0]);
	});

	it("does not wait while a run ahead has yet to choose", async () => {
		const seen = await choose([{ ...probing, undecidedAhead: 1 }]);
		assert.deepEqual([seen.decision.tier, seen.waited], ["github", 0]);
	});

	it("waits for the fleet even when the local box is already taking jobs", async () => {
		const local = taken("hobo-local-host", 5, 30);
		const seen = await choose(
			[
				{ ...probing, jobs: [local] },
				{ ...probing, jobs: [local, taken("hobo", 12, -5)] },
			],
			{ localEnrolled: true },
		);
		assert.deepEqual(
			[seen.decision.tier, seen.waited],
			["fleet", PROBE_POLL_SECONDS],
		);
	});

	it("falls back to the local box when the probe finds only that", async () => {
		const seen = await choose(
			[probing, { ...probing, jobs: [taken("hobo-local-host", 8, -5)] }],
			{ localEnrolled: true },
		);
		assert.equal(seen.decision.tier, "local");
		assert.equal(seen.waited, PROBE_WAIT_SECONDS);
	});
});

/** GitHub's REST API on a local port, answering each path from `answer`. */
const withGithub = async <T>(
	answer: (path: string) => JsonValue,
	run: (apiUrl: string) => Promise<T>,
) => {
	const server = createServer((request, response) => {
		response.setHeader("content-type", "application/json");
		response.end(JSON.stringify(answer(request.url ?? "")));
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	// SAFETY: a server listening on a TCP port reports an AddressInfo.
	const { port } = server.address() as AddressInfo;
	try {
		return await run(`http://127.0.0.1:${port}`);
	} finally {
		await new Promise((done) => server.close(done));
	}
};

/** No routing slip: the relay has written none. */
const _NO_SLIP = { routingConfig: COMMITTED, fetch: slipApi(undefined) };
/** A slip must not be read here: a pinned run decides without it. */
const NO_SLIP_CALL = {
	routingConfig: COMMITTED,
	fetch: async (): Promise<never> => {
		throw new Error("the slip must not be read here");
	},
};

/** The lines the script printed, and its decision. */
const printedBy = async (
	run: () => Promise<RouteDecision>,
): Promise<{ decision: RouteDecision; lines: string[] }> => {
	const lines: string[] = [];
	const log = console.log;
	console.log = (...parts: unknown[]) => {
		lines.push(parts.map(String).join(" "));
	};
	try {
		return { decision: await run(), lines };
	} finally {
		console.log = log;
	}
};
const noticesIn = (lines: readonly string[]) =>
	lines.filter((line) => line.startsWith("::notice title=hobo-ci-route::"));
const warningsIn = (lines: readonly string[]) =>
	lines.filter((line) =>
		line.startsWith("::warning title=hobo-ci-route-fallback::"),
	);
/** The `hobo-ci-route` notice a decision should print, field by field. */
const notice = (fields: {
	workflow?: string;
	tier: string;
	runner: string;
	slip: string;
	why: string;
	refusedBy: string;
}) =>
	`::notice title=hobo-ci-route::${JSON.stringify({
		v: 2,
		workflow: fields.workflow ?? "",
		tier: fields.tier,
		runner: fields.runner,
		slip: fields.slip,
		why: fields.why,
		refusedBy: fields.refusedBy,
	})}`;

describe("the committed routing policy the route job reads", () => {
	it("requires the committed policy", () => {
		const settings = routeSettings(readRunnerRouting(COMMITTED));
		assert.equal(settings.localRunner, false);
		assert.equal(settings.externalPools.length, 2);
		assert.throws(() => routeSettings(undefined), /valid runnerRouting/);
	});

	it("lends the trunk label to PR batches only when box.trunkLend is 1", () => {
		const policy = readRunnerRouting(COMMITTED);
		assert.ok(policy);
		assert.equal(routeSettings(policy).trunkLend, false);
		assert.equal(
			routeSettings({ ...policy, box: { ...policy.box, trunkLend: 1 } })
				.trunkLend,
			true,
		);
	});

	it("counts no slip and an expired slip as absent, every other refusal as unusable", () => {
		assert.deepEqual(ABSENT_SLIP_WHYS, [
			NO_ROUTING_SLIP,
			SLIP_REFUSAL_WHY.expired,
		]);
	});
});

const _boatCapacityFetch: typeof fetch = async (url) => {
	const path = String(url);
	if (path.includes("/git/"))
		return Response.json({ message: "Not Found" }, { status: 404 });
	if (path.includes("/actions/runners"))
		return Response.json({
			runners: [
				{
					name: "boat-1",
					status: "online",
					busy: false,
					labels: [{ name: "boat" }],
				},
			],
		});
	if (path.includes("/jobs"))
		return Response.json({
			jobs: [1, 2].map((index) => ({
				run_id: 40,
				status: "completed",
				conclusion: "success",
				labels: ["boat"],
				runner_name: `boat-runner-${index}`,
				created_at: new Date(SLIP_NOW - 180_000).toISOString(),
				started_at: new Date(SLIP_NOW - 175_000).toISOString(),
				completed_at: new Date(SLIP_NOW - 60_000).toISOString(),
			})),
		});
	if (path.includes("/actions/runs"))
		return Response.json({
			workflow_runs: [
				{
					id: 40,
					path: ".github/workflows/hobo-ci.yml",
					status: "in_progress",
					created_at: new Date(SLIP_NOW - 180_000).toISOString(),
					updated_at: new Date(SLIP_NOW - 60_000).toISOString(),
				},
			],
		});
	return Response.json({ message: "Not Found" }, { status: 404 });
};

describe("the script as a whole", () => {
	it("does not read the slip or the queue for a tier pinned by argument", async () => {
		const pinned = await main(
			["--route", "fleet"],
			{
				GITHUB_EVENT_NAME: "merge_group",
				GITHUB_API_URL: "http://127.0.0.1:9",
			},
			NO_SLIP_CALL,
		);
		assert.equal(pinned.runner, "hobo-trunk");
		const hosted = await main(
			["--route=github"],
			{
				GITHUB_EVENT_NAME: "pull_request",
				GITHUB_API_URL: "http://127.0.0.1:9",
			},
			NO_SLIP_CALL,
		);
		assert.equal(hosted.runner, "ubuntu-24.04");
		const fleet = await main(
			["--route", "fleet"],
			{
				GITHUB_EVENT_NAME: "pull_request",
				GITHUB_REPOSITORY: "acme/app",
				GITHUB_API_URL: "http://127.0.0.1:9",
			},
			NO_SLIP_CALL,
		);
		assert.deepEqual([fleet.tier, fleet.runner], ["fleet", "hobo"]);
	});

	it("follows the committed pin and labels, and a dispatch's own choice over them", async () => {
		const env = {
			GITHUB_EVENT_NAME: "push",
			GITHUB_API_URL: "http://127.0.0.1:9",
		};
		const pinnedLocal = withRouting((routing) => {
			routing.pin = "local";
			routing.labels = {
				fleet: "acme",
				trunk: "acme-trunk",
				local: "acme-local",
				github: "ubuntu-24.04",
				box: "acme-box",
			};
		});
		const local = await main([], env, {
			...NO_SLIP_CALL,
			routingConfig: pinnedLocal,
		});
		assert.deepEqual([local.tier, local.runner], ["local", "acme-local"]);
		const dispatched = await main(["--route", "fleet"], env, {
			...NO_SLIP_CALL,
			routingConfig: pinnedLocal,
		});
		assert.deepEqual(
			[dispatched.tier, dispatched.runner],
			["fleet", "acme-trunk"],
		);
	});

	it("honours a pin even when a local run was attested", async () => {
		const pinned = await main(
			["--attested", "true", "--route", "fleet"],
			{
				GITHUB_EVENT_NAME: "merge_group",
				GITHUB_API_URL: "http://127.0.0.1:9",
			},
			NO_SLIP_CALL,
		);
		assert.equal(pinned.runner, "hobo-trunk");
	});

	it("writes runner, tier and shard_runner as step outputs", async () => {
		const dir = mkdtempSync(join(tmpdir(), "hobo-route-output-"));
		try {
			const output = join(dir, "output");
			writeFileSync(output, "");
			await main(
				["--route", "fleet"],
				{ GITHUB_EVENT_NAME: "push", GITHUB_OUTPUT: output },
				NO_SLIP_CALL,
			);
			assert.equal(
				readFileSync(output, "utf8"),
				"box_runner=\nrunner=hobo-trunk\ntier=fleet\nshard_runner=hobo-trunk\ncache_tier=host-shared\ncache_api=\n",
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("names the box label for the deps-image job only when committed boxRunner is on", async () => {
		const dir = mkdtempSync(join(tmpdir(), "hobo-route-box-"));
		try {
			const output = join(dir, "output");
			const run = async (config: string | undefined) => {
				writeFileSync(output, "");
				await main(
					["--route", "fleet"],
					{ GITHUB_EVENT_NAME: "pull_request", GITHUB_OUTPUT: output },
					{ ...NO_SLIP_CALL, routingConfig: config },
				);
				return readFileSync(output, "utf8").split("\n")[0];
			};
			// Today's behaviour: the committed policy and the code's default leave it off.
			assert.equal(await run(withRouting(() => {})), "box_runner=");
			await assert.rejects(run("{}"), /valid runnerRouting/);
			assert.equal(
				await run(
					withRouting((routing) => {
						routing.boxRunner = true;
					}),
				),
				"box_runner=hobo-box",
			);
			assert.equal(
				await run(
					withRouting((routing) => {
						routing.boxRunner = true;
						routing.labels = { ...routing.labels, box: "acme-box" };
					}),
				),
				"box_runner=acme-box",
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("the script reading the slip", () => {
	/** GitHub's queue with a runner that took the probe's `hobo` job a minute ago. */
	const _fleetUpPages = (path: string): JsonValue => {
		const ago = (seconds: number) =>
			new Date(SLIP_NOW - seconds * 1000).toISOString();
		if (path.includes("/actions/runners"))
			return {
				runners: [
					{
						name: "hobo-1",
						status: "online",
						busy: false,
						labels: [{ name: "hobo" }],
					},
				],
			};
		return path.includes("/jobs")
			? {
					jobs: [
						{
							run_id: 40,
							status: "completed",
							labels: ["hobo"],
							runner_name: "hobo-1",
							created_at: ago(65),
							started_at: ago(60),
						},
					],
				}
			: {
					workflow_runs: [
						{
							id: 40,
							path: PROBE_WORKFLOW_PATH,
							status: "completed",
							created_at: ago(65),
							updated_at: ago(50),
						},
					],
				};
	};
	const slipFromFixtureAndQueueFromServerFetch =
		(message: string | undefined): typeof fetch =>
		async (url, init) =>
			String(url).includes("/git/")
				? slipApi(message)(url, init)
				: fetch(url, init);
	const route = (
		apiUrl: string,
		message: string | undefined,
		env: Record<string, string> = {},
		argv: string[] = [],
		routingConfig = COMMITTED,
		verifyPrBatchCapacity?: PrBatchCapacityVerifier,
	) =>
		printedBy(() =>
			main(
				argv,
				{
					GITHUB_EVENT_NAME: "pull_request",
					GITHUB_REPOSITORY: "Hobo-Labs/HoBo",
					GITHUB_RUN_ID: "51",
					GITHUB_API_URL: apiUrl,
					...env,
				},
				{
					routingConfig,
					eventPayload:
						env.GITHUB_EVENT_NAME === "push" ? undefined : SAME_REPOSITORY_PULL,
					fetch: slipFromFixtureAndQueueFromServerFetch(message),
					now: () => SLIP_NOW,
					verifyPrBatchCapacity,
				},
			),
		);

	/** A finished probe and the actual jobs observed for the requested labels. */
	const observed =
		(jobs: JsonValue[]) =>
		(path: string): JsonValue => {
			if (path.includes("/actions/runners")) {
				const labels = new Set<string>();
				for (const job of jobs) {
					const row = job as {
						labels?: readonly string[];
						runner_name?: string | null;
						status?: string;
					};
					const label = row.labels?.[0];
					if (label && row.runner_name && row.status !== "queued")
						labels.add(label);
				}
				return {
					runners: [...labels].map((label, index) => ({
						name: `${label}-idle-${index + 1}`,
						status: "online",
						busy: false,
						labels: [{ name: label }],
					})),
				};
			}
			if (path.includes("/jobs")) return { jobs };
			return {
				workflow_runs: [
					{
						id: 40,
						path: PROBE_WORKFLOW_PATH,
						status: "completed",
						created_at: new Date(SLIP_NOW - 70_000).toISOString(),
						updated_at: new Date(SLIP_NOW - 50_000).toISOString(),
					},
				],
			};
		};
	const pickup = (label: string) => ({
		run_id: 40,
		status: "completed",
		labels: [label],
		runner_name: "runner-1",
		created_at: new Date(SLIP_NOW - 65_000).toISOString(),
		started_at: new Date(SLIP_NOW - 60_000).toISOString(),
	});
	const waiting = (label: string, seconds: number) => ({
		run_id: 40,
		status: "queued",
		labels: [label],
		created_at: new Date(SLIP_NOW - seconds * 1000).toISOString(),
	});
	const running = (label: string) => ({
		run_id: 40,
		status: "in_progress",
		labels: [label],
		runner_name: "runner-2",
		created_at: new Date(SLIP_NOW - 35_000).toISOString(),
		started_at: new Date(SLIP_NOW - 30_000).toISOString(),
	});
	const runnersPage = (
		label: string,
		online: number,
		busy: number,
	): JsonValue => ({
		runners: Array.from({ length: online }, (_, index) => ({
			name: `${label}-${index + 1}`,
			status: "online",
			busy: index < busy,
			labels: [{ name: label }],
		})),
	});
	const observedWithRunners =
		(jobs: JsonValue[], page: JsonValue) =>
		(path: string): JsonValue =>
			path.includes("/actions/runners") ? page : observed(jobs)(path);
	const mergeGroupIdentity = {
		GITHUB_REPOSITORY_ID: "1274791462",
		GITHUB_REPOSITORY_OWNER_ID: "344805935",
		GITHUB_RUN_ATTEMPT: "1",
		GITHUB_SHA: "d".repeat(40),
	};
	const mergeGroupCi = {
		...mergeGroupIdentity,
		GITHUB_EVENT_NAME: "merge_group",
		GITHUB_WORKFLOW_REF:
			"Hobo-Labs/HoBo/.github/workflows/hobo-ci.yml@refs/heads/gh-readonly-queue/main",
		GITHUB_TOKEN: "token",
	};
	const mergeGroupRelease = {
		...mergeGroupIdentity,
		GITHUB_EVENT_NAME: "merge_group",
		GITHUB_WORKFLOW_REF:
			"Hobo-Labs/HoBo/.github/workflows/release-hobo.yml@refs/heads/gh-readonly-queue/main",
		GITHUB_TOKEN: "token",
	};

	it("requires positive trunk pickup evidence before calling capacity idle", () => {
		assert.equal(mergeGroupTrunkHasIdleCapacity(idle), false);
		assert.equal(mergeGroupTrunkHasIdleCapacity(up), true);
		assert.equal(mergeGroupTrunkHasIdleCapacity({ ...up, queued: 1 }), false);
	});

	it("asks every fleet pool, then falls back to GitHub-hosted, when the merge-group Fabric probe is unreadable", async () => {
		const { decision, lines } = await printedBy(() =>
			main(
				[],
				{
					...mergeGroupCi,
					GITHUB_API_URL: "https://api.github.com",
					GITHUB_REPOSITORY: "Hobo-Labs/HoBo",
					GITHUB_REPOSITORY_ID: "1274791462",
					GITHUB_REPOSITORY_OWNER_ID: "344805935",
				},
				{
					routingConfig: COMMITTED,
					fetch: async (url) =>
						publicRepoRead(url) ?? new Response(null, { status: 503 }),
				},
			),
		);
		assert.deepEqual(
			[decision.tier, decision.runner, decision.refusedBy],
			["github", "ubuntu-24.04", "queue"],
		);
		assert.match(
			decision.reason,
			/merge-group Fabric found no healthy fleet capacity/u,
		);
		assert.match(
			decision.mergeGroupHostedProbe?.summary ?? "",
			/merge-group Fabric queue probe is unreadable/u,
		);
		assert.match(
			lines.join("\n"),
			/hobo-ci-route-fallback::merge-group Fabric queue probe is unreadable.*asking every fleet pool/u,
		);
	});

	it("treats one queued hosted job as no merge-group hosted capacity", async () => {
		await withGithub(
			observed([waiting("ubuntu-24.04", 2), pickup("hobo-trunk")]),
			async (apiUrl) => {
				const { decision, lines } = await route(
					apiUrl,
					undefined,
					mergeGroupCi,
					[],
					COMMITTED,
					async (scope) => {
						assert.equal(scope.runner, "hobo-trunk");
						return true;
					},
				);
				assert.equal(decision.tier, "fleet");
				assert.equal(decision.runner, "hobo-trunk");
				assert.equal(decision.mergeGroupHostedProbe?.idle, false);
				assert.match(
					lines.join("\n"),
					/merge-group hosted probe:.*idle=false/u,
				);
			},
		);
	});

	it("reads the merge-group Fabric queue through the caller's fetch, not io.fetch", async () => {
		const queueFetch: typeof fetch = async (url) => {
			const path = String(url);
			if (path.includes("/git/"))
				return Response.json({ message: "Not Found" }, { status: 404 });
			if (path.includes("/actions/runners"))
				return Response.json(runnersPage("hobo-trunk", 1, 0));
			if (path.includes("/jobs"))
				return Response.json({
					jobs: [...saturatedHostedQueue(), pickup("hobo-trunk")],
				});
			return Response.json({
				workflow_runs: [
					{
						id: 40,
						path: ".github/workflows/hobo-ci.yml",
						status: "in_progress",
						created_at: new Date(SLIP_NOW - 10_000).toISOString(),
						updated_at: new Date(SLIP_NOW - 10_000).toISOString(),
					},
				],
			});
		};
		const { decision } = await printedBy(() =>
			main(
				[],
				{
					...mergeGroupCi,
					GITHUB_REPOSITORY: "Hobo-Labs/HoBo",
					GITHUB_RUN_ID: "51",
					GITHUB_API_URL: "https://api.example.invalid",
				},
				{
					routingConfig: COMMITTED,
					eventPayload: SAME_REPOSITORY_PULL,
					fetch: queueFetch,
					now: () => SLIP_NOW,
					verifyPrBatchCapacity: async () => true,
				},
			),
		);
		assert.deepEqual(
			[decision.tier, decision.runner, decision.refusedBy],
			["fleet", "hobo-trunk", "none"],
		);
		assert.deepEqual(decision.slip, { kind: "unasked", why: "merge-group" });
	});

	const saturatedHostedQueue = () =>
		Array.from({ length: DEFAULT_MAX_QUEUED + 1 }, (_, index) =>
			waiting("ubuntu-24.04", 10 + index),
		);
	const refusingOnDemand = () => [
		waiting(AGENT37_OVERFLOW_RUNNER_LABEL, 200),
		waiting("hobo-arc", 200),
	];

	const prBatchCi = {
		GITHUB_EVENT_NAME: "pull_request",
		GITHUB_WORKFLOW_REF:
			"Hobo-Labs/HoBo/.github/workflows/hobo-ci.yml@refs/pull/1/merge",
		GITHUB_REPOSITORY: "Hobo-Labs/HoBo",
		GITHUB_REPOSITORY_ID: "1274791462",
		GITHUB_REPOSITORY_OWNER_ID: "344805935",
		GITHUB_RUN_ID: "51",
		GITHUB_TOKEN: "token",
	};
	const forkPull: JsonValue = {
		pull_request: {
			base: { repo: { full_name: "Hobo-Labs/HoBo" } },
			head: { repo: { full_name: "someone/HoBo" } },
		},
	};
	const publicRepoRead = (url: RequestInfo | URL): Response | undefined =>
		String(url) === "https://api.github.com/repos/Hobo-Labs/HoBo"
			? Response.json({
					id: 1274791462,
					owner: { id: 344805935 },
					private: false,
					visibility: "public",
					disabled: false,
					archived: false,
				})
			: undefined;
	const mergeGroupRoute = (
		answer: (path: string) => JsonValue,
		verifyPrBatchCapacity: PrBatchCapacityVerifier = async () => true,
	) =>
		printedBy(() =>
			main(
				[],
				{
					...mergeGroupCi,
					GITHUB_REPOSITORY: "Hobo-Labs/HoBo",
					GITHUB_RUN_ID: "50",
					GITHUB_API_URL: "https://api.github.com",
				},
				{
					routingConfig: COMMITTED,
					eventPayload: SAME_REPOSITORY_PULL,
					fetch: async (url) =>
						publicRepoRead(url) ??
						Response.json(
							answer(String(url).replace("https://api.github.com", "")),
						),
					now: () => SLIP_NOW,
					verifyPrBatchCapacity,
				},
			),
		);
	const recentPickup = (label: string, waited = 1, ago = 60) => ({
		run_id: 40,
		status: "completed",
		labels: [label],
		runner_name: "runner-1",
		created_at: new Date(SLIP_NOW - (ago + waited) * 1000).toISOString(),
		started_at: new Date(SLIP_NOW - ago * 1000).toISOString(),
	});

	it("ignores same-commit siblings when routing the #2067 merge group to trunk", async () => {
		const own = {
			id: 50,
			status: "in_progress",
			created_at: new Date(SLIP_NOW).toISOString(),
			path: ".github/workflows/hobo-ci.yml",
			head_sha: "S",
		};
		const siblings = [
			{ id: 49, path: ".github/workflows/release-hobo.yml" },
			{ id: 48, path: ".github/workflows/actions-lock.yml" },
			{ id: 47, path: ".github/workflows/release-integration.yml" },
		].map(({ id, path }) => ({
			id,
			status: "queued",
			created_at: new Date(SLIP_NOW).toISOString(),
			path,
			head_sha: "S",
		}));
		const page = {
			workflow_runs: [
				own,
				...siblings,
				{
					id: 40,
					path: PROBE_WORKFLOW_PATH,
					status: "completed",
					created_at: new Date(SLIP_NOW - 70_000).toISOString(),
					updated_at: new Date(SLIP_NOW - 50_000).toISOString(),
				},
			],
		};
		const answer = (path: string): JsonValue =>
			path.includes("/actions/runners")
				? runnersPage("hobo-trunk", 1, 0)
				: path.includes("/jobs")
					? {
							jobs: path.includes("/runs/40/")
								? [recentPickup("hobo-trunk")]
								: [],
						}
					: page;
		const view = await observeQueue({
			read: async (path) => answer(path),
			repository: "Hobo-Labs/HoBo",
			ownRunId: 50,
			labels: ["hobo-trunk"],
			limits,
			nowMs: SLIP_NOW,
		});
		assert.equal(view.undecidedAhead, 0);
		const { decision } = await mergeGroupRoute(answer);
		assert.deepEqual([decision.tier, decision.runner], ["fleet", "hobo-trunk"]);
	});

	it("admits a young full merge-group trunk queue without relaxing PR routing", async () => {
		const youngTrunkQueue = [
			...Array.from({ length: DEFAULT_MAX_QUEUED + 1 }, () =>
				waiting("hobo-trunk", 0),
			),
			recentPickup("hobo-trunk"),
		];
		const { decision } = await mergeGroupRoute(observed(youngTrunkQueue));
		assert.deepEqual([decision.tier, decision.runner], ["fleet", "hobo-trunk"]);
		const prDecision = await chooseRunner({
			observe: async () => ({
				jobs: [
					...Array.from({ length: DEFAULT_MAX_QUEUED + 1 }, () => ({
						runId: 40,
						labels: ["hobo"],
						createdAtMs: NOW,
					})),
					taken("hobo", 1, 60),
				],
				undecidedAhead: 0,
				probeUnderway: false,
			}),
			now: () => NOW,
			sleep: async () => {},
			mode: "auto",
			fleetLabel: "hobo",
			localEnrolled: false,
			limits,
		});
		assert.deepEqual(
			[prDecision.tier, prDecision.runner],
			["github", "ubuntu-24.04"],
		);
	});

	it("keeps the 120-second merge-group queue wait refusal", async () => {
		const { decision } = await mergeGroupRoute(
			observed([waiting("hobo-trunk", 120), recentPickup("hobo-trunk")]),
		);
		assert.deepEqual(
			[decision.tier, decision.runner],
			["github", "ubuntu-24.04"],
		);
	});

	it("keeps the 90-second merge-group confirmation wait refusal", async () => {
		const decision = await confirmMergeGroupFabricFleet({
			fleetDecision: {
				tier: "fleet",
				runner: "hobo-trunk",
				reason: "candidate",
			},
			observe: async () => ({
				jobs: [
					{
						runId: 40,
						labels: ["hobo-trunk"],
						createdAtMs: NOW - 90_000,
					},
					taken("hobo-trunk", 1, 60),
				],
				undecidedAhead: 0,
				probeUnderway: false,
			}),
			now: () => NOW,
			sleep: async () => {},
			fleetLabel: "hobo-trunk",
			githubLabel: "ubuntu-24.04",
			limits,
			slowPickupWindowSeconds: RECENT_PICKUP_SECONDS,
		});
		assert.deepEqual(
			[decision.tier, decision.runner],
			["github", "ubuntu-24.04"],
		);
	});

	it("offers a pool with mostly slow pickups only a sampled share of a merge group, however old the cold start", async () => {
		for (const ago of [20 * 60, 5 * 60]) {
			const { decision } = await mergeGroupRoute(
				observed([
					recentPickup("hobo-trunk", 175, ago),
					recentPickup("hobo-trunk"),
				]),
			);
			assert.deepEqual(
				[decision.tier, decision.runner],
				["fleet", "hobo-trunk"],
			);
		}
	});

	it("never diverts a fork pull-request batch to the fleet when GitHub-hosted is saturated", async () => {
		const asked: string[] = [];
		const batchFetch: typeof fetch = async (url) => {
			asked.push(String(url));
			const repo = publicRepoRead(url);
			if (repo) return repo;
			if (String(url).includes("/jobs"))
				return Response.json({ jobs: saturatedHostedQueue() });
			return Response.json({
				workflow_runs: [
					{
						id: 40,
						path: PROBE_WORKFLOW_PATH,
						status: "completed",
						created_at: new Date(SLIP_NOW - 70_000).toISOString(),
						updated_at: new Date(SLIP_NOW - 50_000).toISOString(),
					},
				],
			});
		};
		const { decision } = await printedBy(() =>
			main(
				[],
				{ ...prBatchCi, GITHUB_API_URL: "https://api.github.com" },
				{
					routingConfig: COMMITTED,
					eventPayload: forkPull,
					fetch: batchFetch,
					now: () => SLIP_NOW,
				},
			),
		);
		assert.deepEqual(
			[decision.tier, decision.runner, decision.refusedBy],
			["github", "ubuntu-24.04", "none"],
		);
		assert.match(decision.reason, /full PR batch.*no verified fleet capacity/u);
		assert.ok(
			!asked.some((path) => path.includes("/actions/runs")),
			asked.join("\n"),
		);
	});

	it("keeps PR batches with missing or malformed repository provenance on GitHub-hosted", async () => {
		for (const eventPayload of [undefined, {}, { pull_request: {} }]) {
			const asked: string[] = [];
			const { decision } = await printedBy(() =>
				main(
					[],
					{ ...prBatchCi, GITHUB_API_URL: "https://api.github.com" },
					{
						routingConfig: COMMITTED,
						eventPayload,
						fetch: async (url) => {
							asked.push(String(url));
							return (
								publicRepoRead(url) ??
								new Response("unexpected queue read", { status: 500 })
							);
						},
						now: () => SLIP_NOW,
					},
				),
			);
			assert.deepEqual(
				[decision.tier, decision.runner, decision.refusedBy],
				["github", "ubuntu-24.04", "none"],
			);
			assert.ok(
				asked.every(
					(path) => path === "https://api.github.com/repos/Hobo-Labs/HoBo",
				),
				asked.join("\n"),
			);
		}
	});

	it("falls back to GitHub-hosted on the event's repository evidence when every read is rate limited", async () => {
		const { decision } = await printedBy(() =>
			main(
				[],
				{ ...prBatchCi, GITHUB_API_URL: "https://api.github.com" },
				{
					routingConfig: COMMITTED,
					eventPayload: {
						pull_request: {
							base: { repo: { full_name: "Hobo-Labs/HoBo" } },
							head: { repo: { full_name: "Hobo-Labs/HoBo" } },
						},
						repository: {
							full_name: "Hobo-Labs/HoBo",
							id: 1274791462,
							owner: { id: 344805935 },
							private: false,
							visibility: "public",
							disabled: false,
							archived: false,
						},
					},
					fetch: async () =>
						new Response("API rate limit exceeded for installation", {
							status: 403,
						}),
					now: () => SLIP_NOW,
				},
			),
		);
		assert.deepEqual(
			[decision.tier, decision.runner, decision.refusedBy],
			["github", "ubuntu-24.04", "queue"],
		);
		assert.match(decision.reason, /hosted-runner queue probe failed/u);
	});

	it("falls back to GitHub-hosted when the same-repository PR batch hosted probe answers 401", async () => {
		const { decision, lines } = await printedBy(() =>
			main(
				[],
				{ ...prBatchCi, GITHUB_API_URL: "https://api.github.com" },
				{
					routingConfig: COMMITTED,
					eventPayload: SAME_REPOSITORY_PULL,
					fetch: async (url) =>
						publicRepoRead(url) ??
						new Response("unauthorized", { status: 401 }),
					now: () => SLIP_NOW,
				},
			),
		);
		assert.deepEqual(
			[decision.tier, decision.runner, decision.refusedBy],
			["github", "ubuntu-24.04", "queue"],
		);
		assert.match(decision.reason, /hosted-runner queue probe failed/u);
		assert.match(
			decision.reason,
			/public standard-runner compute was verified/u,
		);
		assert.match(
			lines.join("\n"),
			/PR batch hosted-runner queue probe failed/u,
		);
	});

	it("fails closed when PR batch hosted probe cannot verify public compute", async () => {
		await assert.rejects(
			main(
				[],
				{
					...prBatchCi,
					GITHUB_TOKEN: "",
					GITHUB_API_URL: "https://api.github.com",
					GITHUB_REPOSITORY_ID: "1274791462",
					GITHUB_REPOSITORY_OWNER_ID: "344805935",
				},
				{
					routingConfig: COMMITTED,
					eventPayload: SAME_REPOSITORY_PULL,
					fetch: async (url) =>
						publicRepoRead(url) ?? new Response("unexpected", { status: 500 }),
					now: () => SLIP_NOW,
				},
			),
			/PR batch hosted-runner public compute evidence is unavailable/u,
		);
	});

	it("fails closed when merge-group probe is unreadable and public compute cannot be verified", async () => {
		await assert.rejects(
			main(
				[],
				{
					...mergeGroupCi,
					GITHUB_TOKEN: "",
					GITHUB_API_URL: "https://api.github.com",
					GITHUB_REPOSITORY: "Hobo-Labs/HoBo",
					GITHUB_REPOSITORY_ID: "1274791462",
					GITHUB_REPOSITORY_OWNER_ID: "344805935",
				},
				{
					routingConfig: COMMITTED,
					fetch: async (url) =>
						publicRepoRead(url) ?? new Response("unexpected", { status: 500 }),
				},
			),
			/merge-group Fabric found no healthy fleet capacity, and public compute evidence is unavailable/u,
		);
	});

	it("fails closed when merge-group probe has no repository and public compute cannot be verified", async () => {
		await assert.rejects(
			main(
				[],
				{
					...mergeGroupCi,
					GITHUB_API_URL: "https://api.github.com",
					GITHUB_REPOSITORY: "",
					GITHUB_REPOSITORY_ID: "1274791462",
					GITHUB_REPOSITORY_OWNER_ID: "344805935",
				},
				{
					routingConfig: COMMITTED,
					fetch: async (url) =>
						publicRepoRead(url) ?? new Response("unexpected", { status: 500 }),
				},
			),
			/merge-group Fabric found no healthy fleet capacity, and public compute evidence is unavailable/u,
		);
	});

	it("rejects fork-origin merge-group pull requests before trusted routing", async () => {
		let claimed = false;
		await assert.rejects(
			main([], mergeGroupCi, {
				routingConfig: COMMITTED,
				eventPayload: forkPull,
				fetch: async () => {
					throw new Error("unexpected read");
				},
				verifyPrBatchCapacity: async () => {
					claimed = true;
					return true;
				},
			}),
			/merge-group fork or unknown pull-request provenance cannot use trusted routing/u,
		);
		assert.equal(claimed, false);
	});

	it("requires a verified claim for pinned merge-group release fleet routing", async () => {
		await withGithub(observed([pickup("hobo-trunk")]), async (apiUrl) => {
			await assert.rejects(
				route(apiUrl, undefined, mergeGroupRelease, ["--route", "fleet"]),
				/merge-group fleet routing requires a verified capacity and Broker claim/u,
			);
			const { decision } = await route(
				apiUrl,
				undefined,
				mergeGroupRelease,
				["--route", "fleet"],
				COMMITTED,
				async (scope) => {
					assert.equal(scope.runner, "hobo-trunk");
					assert.equal(
						scope.workflowPath,
						".github/workflows/release-hobo.yml",
					);
					return true;
				},
			);
			assert.deepEqual(
				[decision.tier, decision.runner],
				["fleet", "hobo-trunk"],
			);
			assert.deepEqual(decision.slip, {
				kind: "unasked",
				why: "merge-group",
			});
		});
	});

	it("routes merge-group CI to trunk even while hosted runners have idle capacity", async () => {
		await withGithub(
			observed([pickup("hobo"), pickup("hobo-trunk")]),
			async (apiUrl) => {
				const { decision } = await route(
					apiUrl,
					undefined,
					mergeGroupCi,
					[],
					COMMITTED,
					async () => true,
				);
				assert.deepEqual(
					[decision.tier, decision.runner, decision.refusedBy],
					["fleet", decision.runner, "none"],
				);
				assert.ok(["hobo", "hobo-trunk"].includes(decision.runner));
				assert.match(decision.reason, /capacity chose/u);
				assert.deepEqual(decision.slip, {
					kind: "unasked",
					why: "merge-group",
				});
			},
		);
	});

	it("routes merge-group CI to hobo-trunk when GitHub-hosted is saturated and trunk is idle", async () => {
		await withGithub(
			observed([...saturatedHostedQueue(), pickup("hobo-trunk")]),
			async (apiUrl) => {
				const { decision } = await route(
					apiUrl,
					undefined,
					mergeGroupCi,
					[],
					COMMITTED,
					async () => true,
				);
				assert.deepEqual(
					[decision.tier, decision.runner, decision.refusedBy],
					["fleet", "hobo-trunk", "none"],
				);
				assert.deepEqual(decision.slip, {
					kind: "unasked",
					why: "merge-group",
				});
			},
		);
	});

	it("routes a saturated merge-group batch to trunk on pickup evidence without a Broker claim", async () => {
		await withGithub(
			observedWithRunners(
				[...saturatedHostedQueue(), pickup("hobo-trunk")],
				runnersPage("hobo-trunk", 4, 0),
			),
			async (apiUrl) => {
				const { decision } = await route(apiUrl, undefined, mergeGroupCi);
				assert.deepEqual(
					[decision.tier, decision.runner, decision.refusedBy],
					["fleet", "hobo-trunk", "none"],
				);
				assert.match(decision.reason, /capacity chose hobo-trunk/u);
				assert.equal(decision.mergeGroupHostedProbe?.trunkIdle, true);
				assert.equal(decision.mergeGroupHostedProbe?.runnerPageIdleTrunk, true);
			},
		);
	});

	it("routes a healthy merge-group trunk batch to trunk without a Broker claim", async () => {
		await withGithub(
			observed([...saturatedHostedQueue(), pickup("hobo-trunk")]),
			async (apiUrl) => {
				const { decision } = await route(apiUrl, undefined, mergeGroupCi);
				assert.deepEqual(
					[decision.tier, decision.runner, decision.refusedBy],
					["fleet", "hobo-trunk", "none"],
				);
				assert.match(decision.reason, /capacity chose hobo-trunk/u);
				assert.equal(decision.mergeGroupHostedProbe?.trunkIdle, true);
			},
		);
	});

	it("routes a saturated merge-group batch to a registered idle hobo-trunk runner that has no pickup record yet", async () => {
		const { decision } = await mergeGroupRoute(
			observedWithRunners(
				[...saturatedHostedQueue(), ...refusingOnDemand()],
				runnersPage("hobo-trunk", 4, 0),
			),
		);
		assert.deepEqual(
			[decision.tier, decision.runner, decision.refusedBy],
			["fleet", "hobo-trunk", "none"],
		);
		assert.match(decision.reason, /capacity chose hobo-trunk/u);
	});

	it("keeps a saturated merge-group batch hosted when every hobo-trunk runner is busy", async () => {
		const { decision } = await mergeGroupRoute(
			observedWithRunners(
				[...saturatedHostedQueue(), ...refusingOnDemand()],
				runnersPage("hobo-trunk", 4, 4),
			),
		);
		assert.deepEqual(
			[decision.tier, decision.runner, decision.refusedBy],
			["github", "ubuntu-24.04", "queue"],
		);
		assert.match(decision.reason, /no healthy fleet capacity/u);
		assert.equal(decision.mergeGroupHostedProbe?.runnerPageIdleTrunk, false);
	});

	const mergeGroupLadder = (
		answer: (path: string) => JsonValue,
		observePrepaid?: PrepaidObserver,
	) =>
		printedBy(() =>
			main(
				[],
				{
					...mergeGroupCi,
					GITHUB_REPOSITORY: "Hobo-Labs/HoBo",
					GITHUB_RUN_ID: "50",
					GITHUB_API_URL: "https://api.github.com",
				},
				{
					routingConfig: COMMITTED,
					eventPayload: SAME_REPOSITORY_PULL,
					fetch: async (url) =>
						publicRepoRead(url) ??
						Response.json(
							answer(String(url).replace("https://api.github.com", "")),
						),
					now: () => SLIP_NOW,
					observePrepaid,
					verifyPrBatchCapacity: async () => true,
				},
			),
		);

	it("routes a merge group to the hobo pool when the trunk is not taking jobs", async () => {
		const { decision } = await mergeGroupLadder(
			observed([...saturatedHostedQueue(), pickup("hobo")]),
		);
		assert.deepEqual(
			[decision.tier, decision.runner, decision.refusedBy],
			["fleet", "hobo", "none"],
		);
		assert.match(decision.reason, /capacity chose hobo /u);
	});

	it("routes a merge group to idle prepaid external capacity before GitHub-hosted", async () => {
		const asked: string[] = [];
		const { decision } = await mergeGroupLadder(
			observed([...saturatedHostedQueue(), pickup("boat")]),
			async (candidate) => {
				asked.push(candidate.label);
				return { minutesRemaining: 45, observedAtMs: SLIP_NOW - 60_000 };
			},
		);
		assert.deepEqual(
			[decision.tier, decision.runner, decision.refusedBy],
			["boat", "boat", "none"],
		);
		assert.ok(asked.includes("boat"), asked.join(","));
		assert.match(decision.reason, /45 prepaid minute\(s\) remain at boat/u);
	});

	it("keeps a merge group off metered external capacity whose prepaid balance is unverified, spent or stale", async () => {
		for (const [observePrepaid, why] of [
			[undefined, "unverified"],
			[
				async () => ({ minutesRemaining: 0, observedAtMs: SLIP_NOW }),
				"exhausted",
			],
			[
				async () => ({
					minutesRemaining: 500,
					observedAtMs: SLIP_NOW - PREPAID_EVIDENCE_MAX_AGE_MS - 1,
				}),
				"stale",
			],
		] as const) {
			const { decision, lines } = await mergeGroupLadder(
				observed([
					...saturatedHostedQueue(),
					pickup("depot-ubuntu-24.04"),
					...refusingOnDemand(),
				]),
				observePrepaid,
			);
			assert.deepEqual(
				[decision.tier, decision.runner, decision.refusedBy],
				["github", "ubuntu-24.04", "queue"],
			);
			assert.ok(
				lines.some(
					(line) =>
						line.startsWith("::warning title=hobo-ci-prepaid-refusal::") &&
						line.includes(`"why":"${why}"`),
				),
				lines.join("\n"),
			);
		}
	});

	it("routes a saturated merge group with no trunk pickup to the on-demand prepaid pool (#2943)", async () => {
		const { decision, lines } = await mergeGroupLadder(
			observedWithRunners(
				[...saturatedHostedQueue(), pickup(AGENT37_OVERFLOW_RUNNER_LABEL)],
				{
					message: "Resource not accessible by integration",
				},
			),
		);
		assert.deepEqual(
			[decision.tier, decision.runner, decision.refusedBy],
			["agent37", AGENT37_OVERFLOW_RUNNER_LABEL, "none"],
		);
		assert.match(decision.reason, /capacity chose hobo-agent37/u);
		assert.ok(
			!lines.some((line) =>
				line.startsWith("::warning title=hobo-ci-route-fallback::"),
			),
			lines.join("\n"),
		);
	});

	it("keeps an idle-hosted merge group with no trunk pickup off the on-demand pool", async () => {
		const { decision } = await mergeGroupLadder(observed([]));
		assert.deepEqual(
			[decision.tier, decision.runner],
			["github", "ubuntu-24.04"],
		);
		assert.equal(decision.mergeGroupHostedProbe?.idle, true);
	});

	it("ranks verified idle external runners above on-demand slots", () => {
		const candidates = externalCandidates(
			COMMITTED,
			JSON.parse(COMMITTED).runnerRouting.externalPools,
		);
		const agent37 = candidates.find((entry) => entry.provider === "agent37");
		const boat = candidates.find((entry) => entry.provider === "boat");
		assert.ok(agent37 && boat);
		assert.equal(agent37.concurrency, 8);
		assert.equal(boat.concurrency, 2);
		assert.deepEqual(
			rankExternalCapacity([
				{
					candidate: agent37,
					idleRunners: 8,
					minutesRemaining: undefined,
					onDemand: true,
				},
				{ candidate: boat, idleRunners: 1, minutesRemaining: 10 },
			]).map((entry) => entry.candidate.provider),
			["boat", "agent37"],
		);
	});

	it("keeps an automatic merge-group release on verified public compute when its queue cannot be read", async () => {
		const { decision } = await printedBy(() =>
			main(
				[],
				{
					...mergeGroupRelease,
					GITHUB_API_URL: "https://api.github.com",
					GITHUB_REPOSITORY: "Hobo-Labs/HoBo",
					GITHUB_REPOSITORY_ID: "1274791462",
					GITHUB_REPOSITORY_OWNER_ID: "344805935",
				},
				{
					routingConfig: COMMITTED,
					fetch: async (url) =>
						publicRepoRead(url) ??
						new Response("unexpected queue read", { status: 500 }),
					now: () => SLIP_NOW,
				},
			),
		);
		assert.deepEqual(
			[decision.tier, decision.runner, decision.refusedBy],
			["github", "ubuntu-24.04", "queue"],
		);
		assert.match(
			decision.reason,
			/public standard-runner compute was verified/u,
		);
		assert.deepEqual(decision.slip, { kind: "unasked", why: "merge-group" });
	});

	it("falls back to GitHub-hosted instead of choosing trunk without recent pickup", async () => {
		const { decision, lines } = await printedBy(() =>
			main(
				[],
				{
					...mergeGroupCi,
					GITHUB_API_URL: "https://api.github.com",
					GITHUB_REPOSITORY: "Hobo-Labs/HoBo",
					GITHUB_REPOSITORY_ID: "1274791462",
					GITHUB_REPOSITORY_OWNER_ID: "344805935",
				},
				{
					routingConfig: COMMITTED,
					fetch: async (url) =>
						publicRepoRead(url) ??
						new Response(
							JSON.stringify(
								observed([...saturatedHostedQueue(), ...refusingOnDemand()])(
									String(url).replace("https://api.github.com", ""),
								),
							),
							{ status: 200, headers: { "content-type": "application/json" } },
						),
					now: () => SLIP_NOW,
				},
			),
		);
		assert.deepEqual(
			[decision.tier, decision.runner, decision.refusedBy],
			["github", "ubuntu-24.04", "queue"],
		);
		assert.match(decision.reason, /no healthy fleet capacity/u);
		assert.match(lines.join("\n"), /hobo-ci-route-fallback/);
	});

	it("keeps merge-group Fabric on trunk while its waiters are young", async () => {
		const { decision } = await mergeGroupRoute(
			observed([
				...saturatedHostedQueue(),
				pickup("hobo-trunk"),
				waiting("hobo-trunk", 12),
			]),
		);
		assert.deepEqual(
			[decision.tier, decision.runner, decision.refusedBy],
			["fleet", "hobo-trunk", "none"],
		);
	});

	it("sends a merge-group batch to idle GitHub-hosted when the fleet's only slot is assumed from an unreadable runner page", async () => {
		const priorBatch = Array.from({ length: 31 }, (_, index) => ({
			run_id: 30,
			name: `lane ${index}`,
			status: "completed",
			conclusion: "success",
			labels: ["hobo"],
			runner_name: "hobo-1",
			created_at: new Date(SLIP_NOW - 3_600_000).toISOString(),
			started_at: new Date(SLIP_NOW - 3_590_000).toISOString(),
			completed_at: new Date(SLIP_NOW - 3_000_000).toISOString(),
		}));
		const answer =
			(history: boolean) =>
			(path: string): JsonValue => {
				if (path.includes("/actions/runners"))
					return { message: "Resource not accessible by integration" };
				if (path.includes("/workflows/hobo-ci.yml/runs"))
					return {
						workflow_runs: history ? [{ id: 30, event: "merge_group" }] : [],
					};
				if (path.includes("/runs/30/jobs")) return { jobs: priorBatch };
				return observed([pickup("hobo-trunk"), pickup("hobo")])(path);
			};
		const fit = await mergeGroupRoute(answer(true));
		assert.deepEqual(
			[fit.decision.tier, fit.decision.runner, fit.decision.refusedBy],
			["github", "ubuntu-24.04", "none"],
		);
		assert.match(
			fit.decision.reason,
			/GitHub-hosted is idle and no fleet pool has free slots for a 31-job batch/u,
		);
		assert.equal(fit.decision.mergeGroupHostedProbe?.idle, true);
		assert.deepEqual(warningsIn(fit.lines), []);
		assert.match(fit.lines.join("\n"), /hobo-trunk cannot absorb the batch/u);
		const unknownDemand = await mergeGroupRoute(answer(false));
		assert.equal(unknownDemand.decision.tier, "fleet");
	});

	it("refuses a 14-job merge-group batch on a pool with one free slot while GitHub-hosted is busy (2026-12-05 run 47452986766)", async () => {
		const priorBatch = Array.from({ length: 14 }, (_, index) => ({
			run_id: 30,
			name: `shard ${index}`,
			status: "completed",
			conclusion: "success",
			labels: ["hobo"],
			runner_name: "hobo-1",
			created_at: new Date(SLIP_NOW - 3_600_000).toISOString(),
			started_at: new Date(SLIP_NOW - 3_590_000).toISOString(),
			completed_at: new Date(SLIP_NOW - 3_000_000).toISOString(),
		}));
		const answer =
			(history: boolean) =>
			(path: string): JsonValue => {
				if (path.includes("/actions/runners"))
					return {
						total_count: 1,
						runners: [
							{
								name: "hobo-1",
								status: "online",
								busy: false,
								labels: [{ name: "self-hosted" }, { name: "hobo" }],
							},
						],
					};
				if (path.includes("/workflows/hobo-ci.yml/runs"))
					return {
						workflow_runs: history ? [{ id: 30, event: "merge_group" }] : [],
					};
				if (path.includes("/runs/30/jobs")) return { jobs: priorBatch };
				return observed([
					...saturatedHostedQueue(),
					pickup("hobo-trunk"),
					pickup("hobo"),
				])(path);
			};
		const fit = await mergeGroupRoute(answer(true));
		assert.equal(fit.decision.mergeGroupHostedProbe?.idle, false);
		assert.deepEqual(
			[fit.decision.tier, fit.decision.runner, fit.decision.refusedBy],
			["github", "ubuntu-24.04", "none"],
		);
		assert.match(
			fit.decision.reason,
			/merge-group Fabric: no fleet pool has free slots for a 14-job batch/u,
		);
		assert.match(
			fit.lines.join("\n"),
			/hobo cannot absorb the batch: 1 free slot\(s\)/u,
		);
		const unknownDemand = await mergeGroupRoute(answer(false));
		assert.equal(unknownDemand.decision.tier, "fleet");
	});

	it("falls back to GitHub-hosted while trunk has an old waiter and runs are choosing", async () => {
		const fetchImpl = (path: string) => {
			if (path.includes("/actions/runners"))
				return { total_count: 0, runners: [] };
			if (path.includes("/jobs"))
				return {
					jobs: [
						...saturatedHostedQueue(),
						pickup("hobo-trunk"),
						waiting("hobo-trunk", 200),
						...refusingOnDemand(),
					],
				};
			return {
				workflow_runs: [
					{
						id: 40,
						path: PROBE_WORKFLOW_PATH,
						status: "completed",
						created_at: new Date(SLIP_NOW - 70_000).toISOString(),
						updated_at: new Date(SLIP_NOW - 50_000).toISOString(),
					},
					{
						id: 50,
						path: ".github/workflows/hobo-ci.yml",
						status: "in_progress",
						created_at: new Date(SLIP_NOW - 10_000).toISOString(),
						updated_at: new Date(SLIP_NOW - 10_000).toISOString(),
					},
				],
			};
		};
		const { decision } = await printedBy(() =>
			main(
				[],
				{
					...mergeGroupCi,
					GITHUB_API_URL: "https://api.github.com",
					GITHUB_REPOSITORY: "Hobo-Labs/HoBo",
					GITHUB_REPOSITORY_ID: "1274791462",
					GITHUB_REPOSITORY_OWNER_ID: "344805935",
				},
				{
					routingConfig: COMMITTED,
					fetch: async (url) =>
						publicRepoRead(url) ??
						new Response(
							JSON.stringify(
								fetchImpl(String(url).replace("https://api.github.com", "")),
							),
							{ status: 200, headers: { "content-type": "application/json" } },
						),
					now: () => SLIP_NOW,
				},
			),
		);
		assert.deepEqual(
			[decision.tier, decision.runner, decision.refusedBy],
			["github", "ubuntu-24.04", "queue"],
		);
	});

	it("ignores a hostile trunk slip on merge-group Fabric", async () => {
		const hostile = structuredClone(JSON.parse(OPEN_SLIP));
		hostile.classes.trunk = {
			runner: "hobo",
			tier: "fleet",
			reason: "fleet-open",
		};
		await withGithub(
			observed([...saturatedHostedQueue(), pickup("hobo-trunk")]),
			async (apiUrl) => {
				const { decision } = await route(
					apiUrl,
					JSON.stringify(hostile),
					mergeGroupCi,
					[],
					COMMITTED,
					async () => true,
				);
				assert.notEqual(decision.runner, "hobo");
				assert.equal(decision.tier, "fleet");
				assert.equal(decision.runner, "hobo-trunk");
				assert.deepEqual(decision.slip, {
					kind: "unasked",
					why: "merge-group",
				});
			},
		);
	});

	it("never routes merge-group Fabric to the general hobo label while the trunk has idle capacity", async () => {
		await withGithub(
			observed([...saturatedHostedQueue(), pickup("hobo-trunk")]),
			async (apiUrl) => {
				const { decision } = await route(
					apiUrl,
					undefined,
					mergeGroupCi,
					[],
					COMMITTED,
					async () => true,
				);
				assert.deepEqual(
					[decision.tier, decision.runner, decision.refusedBy],
					["fleet", "hobo-trunk", "none"],
				);
				assert.doesNotMatch(decision.runner, /^hobo$/u);
			},
		);
	});

	it("routes merge-group CI to GitHub-hosted when hobo-trunk has no recent pickup", async () => {
		const { decision } = await mergeGroupRoute(observed([]));
		assert.deepEqual(
			[decision.tier, decision.runner, decision.refusedBy],
			["github", "ubuntu-24.04", "queue"],
		);
	});

	it("refuses merge-group Fabric auto routing without committed policy", async () => {
		await assert.rejects(
			() =>
				main([], mergeGroupCi, {
					...NO_SLIP_CALL,
					routingConfig: "{}",
				}),
			/valid runnerRouting policy is required/u,
		);
	});

	it("keeps an open fleet slip only when its exact label is taking jobs", async () => {
		await withGithub(observed([pickup("hobo")]), async (apiUrl) => {
			const { decision } = await route(apiUrl, OPEN_SLIP);
			assert.deepEqual(
				[decision.tier, decision.runner, decision.refusedBy],
				["fleet", "hobo", "none"],
			);
			assert.match(decision.reason, /fleet-open/);
		});
	});

	it("routes a saturated merge group to the on-demand pool only while a slot is free of waiting and running jobs", async () => {
		const { decision: partly } = await mergeGroupLadder(
			observed([
				...saturatedHostedQueue(),
				pickup("hobo-agent37"),
				...Array.from({ length: 5 }, () => running("hobo-agent37")),
				waiting("hobo-agent37", 20),
				waiting("hobo-arc", 200),
			]),
		);
		assert.deepEqual(
			[partly.tier, partly.runner],
			["agent37", AGENT37_OVERFLOW_RUNNER_LABEL],
		);
		assert.match(partly.reason, /capacity chose hobo-agent37/u);
		const { decision: full } = await mergeGroupLadder(
			observed([
				...saturatedHostedQueue(),
				pickup("hobo-agent37"),
				...Array.from({ length: 8 }, () => running("hobo-agent37")),
				...Array.from({ length: 4 }, () => running("hobo-arc")),
			]),
		);
		assert.deepEqual([full.tier, full.runner], ["github", "ubuntu-24.04"]);
	});

	it("spreads a saturated merge group across the on-demand pools by free slots", async () => {
		const route = async (busyAgent37: number, busyArc: number) =>
			(
				await mergeGroupLadder(
					observed([
						...saturatedHostedQueue(),
						pickup("hobo-agent37"),
						pickup("hobo-arc"),
						...Array.from({ length: busyAgent37 }, () =>
							running("hobo-agent37"),
						),
						...Array.from({ length: busyArc }, () => running("hobo-arc")),
					]),
				)
			).decision;
		const agent37First = await route(0, 0);
		assert.deepEqual(
			[agent37First.tier, agent37First.runner],
			["agent37", "hobo-agent37"],
		);
		const arcNext = await route(5, 0);
		assert.ok(["hobo-arc", "hobo-agent37"].includes(arcNext.runner));
		assert.match(arcNext.reason, /capacity chose/u);
		const arcFull = await route(5, 4);
		assert.deepEqual(
			[arcFull.tier, arcFull.runner],
			["agent37", "hobo-agent37"],
		);
		const arcRefusing = await mergeGroupLadder(
			observed([
				...saturatedHostedQueue(),
				...Array.from({ length: 8 }, () => running("hobo-agent37")),
				waiting("hobo-arc", 200),
			]),
		);
		assert.deepEqual(
			[arcRefusing.decision.tier, arcRefusing.decision.runner],
			["github", "ubuntu-24.04"],
		);
	});

	it("keeps a busy fleet with timely pickups even when several jobs are queued (R4)", async () => {
		await withGithub(
			observed([
				pickup("hobo-trunk"),
				...Array.from({ length: DEFAULT_MAX_QUEUED + 1 }, () =>
					waiting("hobo-trunk", 10),
				),
			]),
			async (apiUrl) => {
				const { decision } = await route(apiUrl, OPEN_SLIP, {
					GITHUB_EVENT_NAME: "push",
				});
				assert.deepEqual(
					[decision.tier, decision.runner, decision.refusedBy],
					["fleet", "hobo-trunk", "none"],
				);
				assert.match(decision.reason, /fleet-busy/);
			},
		);
	});

	it("annotates why no slip was read for a pinned run", async () => {
		const env = {
			GITHUB_EVENT_NAME: "push",
			GITHUB_API_URL: "http://127.0.0.1:9",
			GITHUB_WORKFLOW_REF:
				"Hobo-Labs/HoBo/.github/workflows/hobo-ci.yml@refs/heads/main",
		};
		const unasked = (why: string) => [
			notice({
				workflow: "hobo-ci.yml",
				tier: "github",
				runner: "ubuntu-24.04",
				slip: "unasked",
				why,
				refusedBy: "none",
			}),
		];
		assert.deepEqual(
			noticesIn(
				(await printedBy(() => main(["--route", "github"], env, NO_SLIP_CALL)))
					.lines,
			),
			unasked("pinned"),
		);
	});
});

describe("hobo pool saturation overflow", () => {
	it("counts the online runners serving the pool label, busy or not", () => {
		const runner = (
			busy: boolean,
			labels: readonly string[],
			status = "online",
		) => ({
			name: "hobo-runner",
			status,
			busy,
			labels: labels.map((name) => ({ name })),
		});
		assert.deepEqual(
			fleetPoolRunners(
				{
					runners: [
						runner(true, ["self-hosted", "linux", "hobo"]),
						runner(false, ["hobo"]),
						runner(true, ["hobo"], "offline"),
						runner(false, ["hobo-trunk"]),
						runner(false, ["HoBo"]),
					],
				},
				"hobo",
			),
			{ online: 3, busy: 1 },
		);
		assert.deepEqual(fleetPoolRunners({ runners: [] }, "hobo"), {
			online: 0,
			busy: 0,
		});
	});

	it("says nothing when the runner list is not the shape GitHub answers", () => {
		assert.equal(
			fleetPoolRunners(
				{ message: "Resource not accessible by integration" },
				"hobo",
			),
			undefined,
		);
		assert.equal(fleetPoolRunners({ workflow_runs: [] }, "hobo"), undefined);
		assert.equal(fleetPoolRunners({}, "hobo"), undefined);
		assert.equal(
			fleetPoolRunners({ runners: [{ status: "online" }] }, "hobo"),
			undefined,
		);
	});

	it("names the first label with an idle online runner on a fetched page", () => {
		const runner = (
			label: string,
			busy: boolean,
			status = "online",
		): JsonValue => ({
			name: `${label}-runner`,
			status,
			busy,
			labels: [{ name: label }],
		});
		const page: JsonValue = {
			runners: [
				runner("hobo-trunk", true),
				runner("hobo", false),
				runner("hobo-agent37", false, "offline"),
			],
		};
		assert.equal(idleRunnerOnPage(page, ["hobo-trunk", "hobo"]), "hobo");
		assert.equal(idleRunnerOnPage(page, ["hobo-trunk"]), undefined);
		assert.equal(idleRunnerOnPage(page, ["hobo-agent37"]), undefined);
		assert.equal(
			idleRunnerOnPage({ message: "forbidden" }, ["hobo", "hobo-trunk"]),
			undefined,
		);
	});

	it("reads the host CPU percent only as a bare integer", () => {
		assert.equal(parseNodeCpuPercent("93"), 93);
		assert.equal(parseNodeCpuPercent(" 91 "), 91);
		assert.equal(parseNodeCpuPercent("0"), 0);
		for (const bad of ["93.5", "95%", "high", "  ", ""])
			assert.equal(parseNodeCpuPercent(bad), undefined, JSON.stringify(bad));
		assert.equal(parseNodeCpuPercent(undefined), undefined);
	});

	it("saturates when every online pool runner is busy, or the host CPU is past the limit", () => {
		assert.equal(HOBO_POOL_CPU_SATURATED_ABOVE_PERCENT, 90);
		assert.deepEqual(
			hoboPoolSaturation({
				runners: { online: 5, busy: 5 },
				cpuPercent: undefined,
				label: "hobo",
			}),
			{
				saturated: true,
				summary:
					"the hobo pool has no idle capacity (5 of 5 online hobo runners busy)",
			},
		);
		assert.deepEqual(
			hoboPoolSaturation({
				runners: { online: 2, busy: 0 },
				cpuPercent: 93,
				label: "hobo",
			}),
			{
				saturated: true,
				summary:
					"the hobo pool has no idle capacity (0 of 2 online hobo runners busy; host node CPU 93%)",
			},
		);
		assert.equal(
			hoboPoolSaturation({
				runners: { online: 3, busy: 2 },
				cpuPercent: 90,
				label: "hobo",
			}).saturated,
			false,
		);
	});

	it("never saturates on an unreadable runner page or a readable zero-online pool", () => {
		const unknown = hoboPoolSaturation({
			runners: undefined,
			cpuPercent: undefined,
			label: "hobo",
		});
		assert.equal(unknown.saturated, false);
		assert.match(unknown.summary, /saturation unknown.*unreadable/u);
		const empty = hoboPoolSaturation({
			runners: { online: 0, busy: 0 },
			cpuPercent: undefined,
			label: "hobo-trunk",
		});
		assert.equal(empty.saturated, false);
		assert.match(empty.summary, /0 online runners on a readable page/u);
	});

	const _poolPages = (
		runnersPage: JsonValue,
		variableValue: string | undefined,
	): ((path: string) => JsonValue) => {
		const pickup = (label: string) => ({
			run_id: 40,
			status: "completed",
			labels: [label],
			runner_name: "runner-1",
			created_at: new Date(SLIP_NOW - 65_000).toISOString(),
			started_at: new Date(SLIP_NOW - 60_000).toISOString(),
		});
		return (path) => {
			if (path.includes("/actions/runners")) return runnersPage;
			if (path.includes("/actions/variables/"))
				return variableValue === undefined
					? { message: "Not Found" }
					: {
							name: HOBO_CI_NODE_CPU_PERCENT_VARIABLE,
							value: variableValue,
						};
			if (path.includes("/jobs"))
				return { jobs: [pickup("hobo"), pickup("hobo-trunk")] };
			return {
				workflow_runs: [
					{
						id: 40,
						path: PROBE_WORKFLOW_PATH,
						status: "completed",
						created_at: new Date(SLIP_NOW - 70_000).toISOString(),
						updated_at: new Date(SLIP_NOW - 50_000).toISOString(),
					},
				],
			};
		};
	};
	const busyPool = (
		online: number,
		busy = online,
		overflowStatus: "online" | "offline" | null = "online",
		overflowBusy = false,
	): JsonValue => ({
		runners: [
			...Array.from({ length: online }, (_, index) => ({
				name: `hobo-runner-${index + 1}`,
				status: "online",
				busy: index < busy,
				labels: [{ name: "hobo" }],
			})),
			...(overflowStatus === null
				? []
				: [
						{
							name: "agent37-runner-1",
							status: overflowStatus,
							busy: overflowBusy,
							labels: [{ name: AGENT37_OVERFLOW_RUNNER_LABEL }],
						},
					]),
		],
	});
	const prBatchEnv = {
		GITHUB_EVENT_NAME: "pull_request",
		GITHUB_WORKFLOW_REF:
			"Hobo-Labs/HoBo/.github/workflows/hobo-ci.yml@refs/pull/1/merge",
		GITHUB_REPOSITORY: "Hobo-Labs/HoBo",
		GITHUB_REPOSITORY_ID: "1274791462",
		GITHUB_REPOSITORY_OWNER_ID: "344805935",
		GITHUB_RUN_ID: "51",
		GITHUB_TOKEN: "token",
	};
	const forkPayload: JsonValue = {
		pull_request: {
			base: { repo: { full_name: "Hobo-Labs/HoBo" } },
			head: { repo: { full_name: "someone/HoBo" } },
		},
	};
	const publicRepo = (url: RequestInfo | URL): Response | undefined =>
		String(url) === "https://api.github.com/repos/Hobo-Labs/HoBo"
			? Response.json({
					id: 1274791462,
					owner: { id: 344805935 },
					private: false,
					visibility: "public",
					disabled: false,
					archived: false,
				})
			: undefined;
	const hostedSaturated = (): JsonValue[] =>
		Array.from({ length: DEFAULT_MAX_QUEUED + 1 }, (_, index) => ({
			run_id: 40,
			status: "queued",
			labels: ["ubuntu-24.04"],
			created_at: new Date(SLIP_NOW - (10 + index) * 1000).toISOString(),
		}));
	const onDemandRefusing = (): JsonValue[] =>
		[AGENT37_OVERFLOW_RUNNER_LABEL, "hobo-arc"].map((label) => ({
			run_id: 40,
			status: "queued",
			labels: [label],
			created_at: new Date(SLIP_NOW - 200_000).toISOString(),
		}));
	const _overflowRoute = (
		answer: (path: string) => JsonValue,
		env: Record<string, string> = {},
		eventPayload: JsonValue | undefined = SAME_REPOSITORY_PULL,
	) =>
		withGithub(answer, (apiUrl) =>
			printedBy(() =>
				main(
					[],
					{
						GITHUB_EVENT_NAME: "pull_request",
						GITHUB_REPOSITORY: "Hobo-Labs/HoBo",
						GITHUB_RUN_ID: "51",
						GITHUB_API_URL: apiUrl,
						GITHUB_TOKEN: "token",
						...env,
					},
					{
						routingConfig: COMMITTED,
						eventPayload,
						fetch: async (url, init) =>
							publicRepo(url) ??
							(String(url).includes("/git/")
								? Response.json({ message: "Not Found" }, { status: 404 })
								: fetch(url, init)),
						now: () => SLIP_NOW,
					},
				),
			),
		);

	it("never sends a fork pull request to the pool or its overflow, however saturated both look", async () => {
		const forkBatchFetch: typeof fetch = async (url) => {
			const repo = publicRepo(url);
			if (repo) return repo;
			const path = String(url);
			if (path.includes("/actions/runners")) return Response.json(busyPool(5));
			if (path.includes("/actions/variables/"))
				return Response.json({ value: "95" });
			if (path.includes("/jobs"))
				return Response.json({ jobs: hostedSaturated() });
			return Response.json({
				workflow_runs: [
					{
						id: 40,
						path: PROBE_WORKFLOW_PATH,
						status: "completed",
						created_at: new Date(SLIP_NOW - 70_000).toISOString(),
						updated_at: new Date(SLIP_NOW - 50_000).toISOString(),
					},
				],
			});
		};
		const { decision, lines } = await printedBy(() =>
			main(
				[],
				{ ...prBatchEnv, GITHUB_API_URL: "https://api.github.com" },
				{
					routingConfig: COMMITTED,
					eventPayload: forkPayload,
					fetch: forkBatchFetch,
					now: () => SLIP_NOW,
				},
			),
		);
		assert.deepEqual(
			[decision.tier, decision.runner, decision.refusedBy],
			["github", "ubuntu-24.04", "none"],
		);
		assert.ok(
			!lines.some((line) => line.includes(AGENT37_OVERFLOW_RUNNER_LABEL)),
			lines.join("\n"),
		);
	});

	it("keeps an unclaimed saturated PR batch hosted when the fleet ladder is unavailable despite idle hobo runners", async () => {
		let runnerPageReads = 0;
		const batchFetch: typeof fetch = async (url) => {
			const repo = publicRepo(url);
			if (repo) return repo;
			const path = String(url);
			if (path.includes("/actions/runners")) {
				runnerPageReads += 1;
				return Response.json(busyPool(5, 4, null));
			}
			if (path.includes("/actions/variables/"))
				return Response.json({ value: "95" });
			if (path.includes("/jobs"))
				return Response.json({
					jobs: [...hostedSaturated(), ...onDemandRefusing()],
				});
			return Response.json({
				workflow_runs: [
					{
						id: 40,
						path: PROBE_WORKFLOW_PATH,
						status: "completed",
						created_at: new Date(SLIP_NOW - 70_000).toISOString(),
						updated_at: new Date(SLIP_NOW - 50_000).toISOString(),
					},
				],
			});
		};
		const { decision, lines } = await printedBy(() =>
			main(
				[],
				{ ...prBatchEnv, GITHUB_API_URL: "https://api.github.com" },
				{
					routingConfig: COMMITTED,
					eventPayload: SAME_REPOSITORY_PULL,
					fetch: batchFetch,
					now: () => SLIP_NOW,
				},
			),
		);
		assert.deepEqual(
			[decision.tier, decision.runner, decision.refusedBy],
			["github", "ubuntu-24.04", "queue"],
		);
		assert.match(decision.reason, /no idle capacity/u);
		assert.match(decision.reason, /batch stays on ubuntu-24\.04/u);
		assert.ok(
			warningsIn(lines).some((line) =>
				line.includes("same-repository PR batch stays on ubuntu-24.04"),
			),
			lines.join("\n"),
		);
		assert.equal(runnerPageReads, 2);
	});

	it("keeps a saturated same-repository PR batch on GitHub-hosted without an idle target fleet runner", async () => {
		const scenarios: readonly {
			runnersPage: JsonValue;
			cpuPercent: string | undefined;
		}[] = [
			{
				runnersPage: { message: "Resource not accessible by integration" },
				cpuPercent: "93",
			},
			{ runnersPage: { runners: [] }, cpuPercent: undefined },
			{
				runnersPage: {
					runners: [
						{
							name: "hobo-busy",
							status: "online",
							busy: true,
							labels: [{ name: "hobo" }],
						},
						{
							name: "agent37-offline",
							status: "offline",
							busy: false,
							labels: [{ name: AGENT37_OVERFLOW_RUNNER_LABEL }],
						},
					],
				},
				cpuPercent: "93",
			},
		];
		for (const scenario of scenarios) {
			const batchFetch: typeof fetch = async (url) => {
				const repo = publicRepo(url);
				if (repo) return repo;
				const path = String(url);
				if (path.includes("/actions/runners"))
					return Response.json(scenario.runnersPage);
				if (path.includes("/actions/variables/"))
					return Response.json(
						scenario.cpuPercent === undefined
							? { message: "Not Found" }
							: { value: scenario.cpuPercent },
					);
				if (path.includes("/jobs"))
					return Response.json({
						jobs: [...hostedSaturated(), ...onDemandRefusing()],
					});
				return Response.json({
					workflow_runs: [
						{
							id: 40,
							path: PROBE_WORKFLOW_PATH,
							status: "completed",
							created_at: new Date(SLIP_NOW - 70_000).toISOString(),
							updated_at: new Date(SLIP_NOW - 50_000).toISOString(),
						},
					],
				});
			};
			const { decision, lines } = await printedBy(() =>
				main(
					[],
					{ ...prBatchEnv, GITHUB_API_URL: "https://api.github.com" },
					{
						routingConfig: COMMITTED,
						eventPayload: SAME_REPOSITORY_PULL,
						fetch: batchFetch,
						now: () => SLIP_NOW,
					},
				),
			);
			assert.deepEqual(
				[decision.tier, decision.runner, decision.refusedBy],
				["github", "ubuntu-24.04", "queue"],
			);
			assert.match(decision.reason, /no idle capacity/u);
			assert.match(decision.reason, /batch stays on ubuntu-24\.04/u);
			assert.ok(
				warningsIn(lines).some((line) =>
					line.includes("same-repository PR batch stays on ubuntu-24.04"),
				),
				lines.join("\n"),
			);
			assert.ok(
				noticesIn(lines).some((line) =>
					line.includes('"runner":"ubuntu-24.04"'),
				),
				lines.join("\n"),
			);
		}
	});

	it("keeps an explicitly pinned fleet on the fleet without reading the pool", async () => {
		const decision = await main(
			["--route", "fleet"],
			{
				GITHUB_EVENT_NAME: "pull_request",
				GITHUB_API_URL: "http://127.0.0.1:9",
			},
			NO_SLIP_CALL,
		);
		assert.deepEqual([decision.tier, decision.runner], ["fleet", "hobo"]);
		assert.doesNotMatch(decision.reason, /hobo pool/u);
	});
});

describe("the route notice", () => {
	it("is one line a workflow command cannot cut short", () => {
		const line = routeAnnotation(
			{
				tier: "github",
				runner: "ubuntu-24.04",
				reason: "",
				refusedBy: "queue",
				slip: { kind: "fallback", why: "100% down\nnext" },
			},
			"hobo-ci.yml",
		);
		assert.doesNotMatch(line, /\n|\r/);
		assert.match(line, /^::notice title=hobo-ci-route::\{"v":2,/);
		assert.match(line, /100%25 down/);
		assert.match(line, /"refusedBy":"queue"/);
	});

	it("names the workflow file the run belongs to", () => {
		assert.equal(
			workflowFile({
				GITHUB_WORKFLOW_REF:
					"Hobo-Labs/HoBo/.github/workflows/pricing-ci.yml@refs/pull/7/merge",
			}),
			"pricing-ci.yml",
		);
		assert.equal(
			workflowFile({ GITHUB_WORKFLOW: "HoBo CI Fabric" }),
			"HoBo CI Fabric",
		);
	});
});

/**
 * Run 43354645076 (push fa092c44f, 2026-11-13; finding 0149) as the route
 * job saw it: the fleet had one trunk job waiting 356 s and had taken up to
 * 307 s to pick one up in the last hour; the hosted relay answered 503. The
 * queue refused the fleet and the run went to GitHub-hosted.
 */
describe("replaying the recorded production cases with no slip (M5)", () => {
	const at = (time: string) => `2026-11-13T${time}Z`;
	const _NOW_149 = Date.parse(at("02:48:19"));
	const RUN = 43354645076;
	const _pages = (path: string): JsonValue => {
		if (!path.includes("/jobs"))
			return {
				workflow_runs: [
					{
						id: RUN,
						status: "in_progress",
						created_at: at("02:48:05"),
						updated_at: at("02:48:11"),
					},
					{
						id: RUN - 9,
						status: "in_progress",
						created_at: at("02:30:00"),
						updated_at: at("02:42:23"),
					},
					{
						id: RUN - 30,
						path: PROBE_WORKFLOW_PATH,
						status: "completed",
						created_at: at("02:40:00"),
						updated_at: at("02:40:10"),
					},
				],
			};
		const runId = Number(/\/runs\/(\d+)\/jobs/.exec(path)?.[1]);
		// The running main run: a trunk job a runner took after 307 s, and one
		// still waiting since 02:42:23.
		if (runId === RUN - 9)
			return {
				jobs: [
					{
						run_id: runId,
						status: "completed",
						labels: ["hobo-trunk"],
						runner_name: "hobo-4c1d9e2a",
						created_at: at("02:20:00"),
						started_at: at("02:25:07"),
					},
					{
						run_id: runId,
						status: "queued",
						labels: ["hobo-trunk"],
						created_at: at("02:42:23"),
					},
				],
			};
		// The probe: a runner took the trunk label's job in 3 s.
		if (runId === RUN - 30)
			return {
				jobs: [
					{
						run_id: runId,
						status: "completed",
						labels: ["hobo-trunk"],
						runner_name: "hobo-runner-7x2kq",
						created_at: at("02:40:00"),
						started_at: at("02:40:03"),
					},
				],
			};
		return { jobs: [] };
	};
});

/**
 * Run 43207388098 (finding 142) as it stood when its plan job started: the
 * box was refusing jobs for lack of memory, ARC took one job ten seconds
 * after it was queued, and the run's own plan job waited 444 s for a runner.
 */
describe("a second ask within a run", () => {
	const RUN = 43207388098;
	const PROBE_RUN = RUN - 500;
	const at = (time: string) => `2026-11-12T${time}Z`;
	const NOW_142 = Date.parse(at("11:21:50"));
	const runsPage = {
		workflow_runs: [
			{
				id: RUN,
				status: "in_progress",
				created_at: at("11:14:02"),
				updated_at: at("11:21:44"),
			},
			// The probe was picked up at once, so the label looked alive.
			{
				id: PROBE_RUN,
				path: PROBE_WORKFLOW_PATH,
				status: "completed",
				created_at: at("11:10:00"),
				updated_at: at("11:10:20"),
			},
		],
	};
	const jobsPages = new Map<number, JsonValue>([
		[
			RUN,
			{
				jobs: [
					{
						run_id: RUN,
						name: "Route runners",
						status: "completed",
						labels: ["ubuntu-24.04"],
						runner_name: "GitHub Actions 1000",
						created_at: at("11:14:02"),
						started_at: at("11:14:06"),
					},
					// Skipped: no image input changed.
					{
						run_id: RUN,
						name: "CI runner image (mise oci)",
						status: "completed",
						labels: ["hobo-trunk"],
						runner_name: "",
						created_at: at("11:14:20"),
						started_at: at("11:14:20"),
					},
					// ARC took it ten seconds after it was queued.
					{
						run_id: RUN,
						name: "CI deps layer (pnpm)",
						status: "completed",
						labels: ["hobo-trunk"],
						runner_name: "hobo-runner-7x2kq",
						created_at: at("11:14:20"),
						started_at: at("11:14:30"),
					},
					{
						run_id: RUN,
						name: "Main workspace plan",
						status: "in_progress",
						labels: ["hobo-trunk"],
						runner_name: "hobo-4c1d9e2a-0b7f-4c55-9a8e-2f6b1d0c3e11",
						created_at: at("11:14:20"),
						started_at: at("11:21:44"),
					},
				],
			},
		],
		[
			PROBE_RUN,
			{
				jobs: [
					{
						run_id: PROBE_RUN,
						status: "completed",
						labels: ["hobo-trunk"],
						runner_name: "hobo-runner-7x2kq",
						created_at: at("11:10:01"),
						started_at: at("11:10:04"),
					},
				],
			},
		],
	]);
	const read = async (path: string): Promise<JsonValue> => {
		if (!path.includes("/jobs")) return runsPage;
		const runId = Number(/\/runs\/(\d+)\/jobs/.exec(path)?.[1]);
		return jobsPages.get(runId) ?? { jobs: [] };
	};
	const reading = (includeOwnRun: boolean, paths: string[] = []) =>
		observeQueue({
			read: async (path) => {
				paths.push(path);
				return read(path);
			},
			repository: "Hobo-Labs/HoBo",
			ownRunId: RUN,
			labels: ["hobo-trunk"],
			limits,
			nowMs: NOW_142,
			includeOwnRun,
		});
	const decide = (includeOwnRun: boolean) =>
		chooseRunner({
			observe: () => reading(includeOwnRun),
			now: () => NOW_142,
			sleep: async () => undefined,
			mode: "auto",
			fleetLabel: "hobo-trunk",
			localEnrolled: false,
			limits,
		});

	it("replays finding 142: with include-own-run the plan job's wait sends the shards to GitHub-hosted", async () => {
		const reask = await decide(true);
		assert.deepEqual(
			[reask.tier, reask.runner, reask.refusedBy],
			["github", "ubuntu-24.04", "queue"],
		);
		assert.match(reask.reason, /took up to 444 s to pick a job up/);
		// The route job's reading, which leaves its own run out, kept the fleet.
		const first = await decide(false);
		assert.deepEqual([first.tier, first.runner], ["fleet", "hobo-trunk"]);
	});

	it("reads this run's own jobs first, and only when asked to", async () => {
		const asked: string[] = [];
		await reading(true, asked);
		assert.equal(
			asked[3],
			`/repos/Hobo-Labs/HoBo/actions/runs/${RUN}/jobs?filter=latest&per_page=100`,
		);
		const left: string[] = [];
		await reading(false, left);
		assert.ok(left.every((path) => !path.includes(`/runs/${RUN}/`)));
	});
});

describe("the routing step without a decision", () => {
	const root = resolve(import.meta.dirname, "..", "..");
	/** The route step's shell script, as the action runs it. */
	const script = (() => {
		const lines = readFileSync(
			join(root, ".github/actions/route-runner/action.yml"),
			"utf8",
		).split("\n");
		const step = lines.indexOf("    - id: route");
		const run = lines.indexOf("      run: |", step);
		assert.ok(step > -1 && run > step);
		const body: string[] = [];
		for (const line of lines.slice(run + 1)) {
			if (line.trim() !== "" && !line.startsWith("        ")) break;
			body.push(line.slice(8));
		}
		return body.join("\n");
	})();
	/**
	 * Runs the step where the routing script was not checked out (finding 146),
	 * with the action's expressions already replaced as GitHub replaces them.
	 */
	const _fallBack = (chosen: {
		route?: string;
		includeOwnRun?: string;
		attested?: string;
		status?: number;
	}) => {
		const expressions = script
			.replace(/^route='\$\{\{.*\}\}'$/m, `route='${chosen.route ?? "auto"}'`)
			.replace(
				/^include_own_run='\$\{\{.*\}\}'$/m,
				`include_own_run='${chosen.includeOwnRun ?? "false"}'`,
			)
			.replace(
				/^attested='\$\{\{.*\}\}'$/m,
				`attested='${chosen.attested ?? "false"}'`,
			);
		assert.doesNotMatch(expressions, /\$\{\{/);
		const dir = mkdtempSync(join(tmpdir(), "hobo-route-fallback-"));
		try {
			const output = join(dir, "output");
			const actionDir = join(dir, ".github/actions/route-runner");
			mkdirSync(actionDir, { recursive: true });
			writeFileSync(output, "");
			const run = spawnSync("bash", ["-c", expressions], {
				cwd: dir,
				encoding: "utf8",
				env: {
					PATH: process.env.PATH ?? "",
					GITHUB_OUTPUT: output,
					GITHUB_EVENT_NAME: "push",
					GITHUB_ACTION_PATH: actionDir,
				},
			});
			assert.equal(run.status, chosen.status ?? 0, run.stderr);
			return { stdout: run.stdout, output: readFileSync(output, "utf8") };
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	};
	const _WARNING =
		/^::warning title=hobo-ci-route-fallback::runner routing did not run \(the routing script failed\)/m;

	it("passes what the run chose to the script as arguments, never as environment", () => {
		assert.match(
			script,
			/"\$\{action_root\}\/scripts\/ci\/route-runner\.mts" \\\n\s+--route "\$\{route\}" --include-own-run "\$\{include_own_run\}" --attested "\$\{attested\}"/,
		);
		// Only a fixed literal can come out of each expression.
		assert.ok(
			script.includes(
				`route='\${{ contains(fromJSON('["auto","fleet","local","github"]'), inputs.route) && inputs.route || 'INVALID' }}'`,
			),
		);
		assert.doesNotMatch(script, /HOBO_CI_/);
	});
});

describe("a slip whose reasons came from the fleet's verdict (O32)", () => {
	const REASON_OF_VERDICT = {
		OPEN: { tier: "fleet", reason: "fleet-open" },
		BUSY: { tier: "fleet", reason: "fleet-busy" },
		NO_MEMBER: { tier: "refused", reason: "no-node" },
		NO_CAPACITY: { tier: "refused", reason: "no-capacity" },
	} as const;
	type VerdictState = keyof typeof REASON_OF_VERDICT;
	const labels = TEST_LABELS;
	const verdictJson = (state: VerdictState) =>
		JSON.stringify({
			fleetId: "flt_hobo",
			label: "hobo",
			state: `VERDICT_STATE_${state}`,
			freeSlots: state === "OPEN" ? 2 : 0,
			asOf: new Date(SLIP_NOW - 30_000).toISOString(),
			expiresAt: new Date(SLIP_NOW + 240_000).toISOString(),
		});
	const slipFrom = (state: VerdictState) => {
		const verdict = parseFleetVerdict(verdictJson(state), SLIP_NOW);
		assert.ok(verdict, `the ${state} verdict parses`);
		const { tier, reason } = REASON_OF_VERDICT[verdict.state];
		const runner = (fleetRunner: string) =>
			tier === "fleet" ? fleetRunner : "";
		return JSON.stringify({
			version: 1,
			repository: "hobo-labs/hobo",
			issuedAt: new Date(SLIP_NOW - 60_000).toISOString(),
			expiresAt: new Date(SLIP_NOW + 540_000).toISOString(),
			classes: {
				pr: { runner: runner(labels.fleet), tier, reason },
				fork: { runner: runner(labels.fleet), tier, reason },
				trunk: { runner: runner(labels.trunk), tier, reason },
			},
			relay: { nodeId: "oracle-box-1", commit: "c7ec8d449" },
		});
	};
	const takingQueue = (path: string): JsonValue =>
		path.includes("/jobs")
			? {
					jobs: [labels.fleet, labels.trunk].map((label) => ({
						run_id: 40,
						status: "completed",
						labels: [label],
						runner_name: "runner-1",
						created_at: new Date(SLIP_NOW - 65_000).toISOString(),
						started_at: new Date(SLIP_NOW - 60_000).toISOString(),
					})),
				}
			: {
					workflow_runs: [
						{
							id: 40,
							path: PROBE_WORKFLOW_PATH,
							status: "completed",
							created_at: new Date(SLIP_NOW - 70_000).toISOString(),
							updated_at: new Date(SLIP_NOW - 50_000).toISOString(),
						},
					],
				};
	const route = (message: string | undefined, event = "pull_request") =>
		withGithub(takingQueue, (apiUrl) =>
			printedBy(() =>
				main(
					[],
					{
						GITHUB_EVENT_NAME: event,
						GITHUB_REPOSITORY: "Hobo-Labs/HoBo",
						GITHUB_RUN_ID: "51",
						GITHUB_API_URL: apiUrl,
					},
					{
						routingConfig: COMMITTED,
						eventPayload: undefined,
						fetch: slipApi(message),
						now: () => SLIP_NOW,
					},
				),
			),
		);

	it("decides from a valid slip an OPEN verdict produced", async () => {
		const { decision, lines } = await route(slipFrom("OPEN"));
		assert.deepEqual(
			[decision.tier, decision.runner, decision.refusedBy],
			["fleet", labels.fleet, "none"],
		);
		assert.deepEqual(warningsIn(lines), []);
		assert.deepEqual(noticesIn(lines), [
			notice({
				tier: "fleet",
				runner: labels.fleet,
				slip: "used",
				why: "fleet-open",
				refusedBy: "none",
			}),
		]);
	});

	it("routes a BUSY fleet as fleet-busy and never refuses it (R4)", async () => {
		for (const event of ["pull_request", "push"]) {
			const { decision, lines } = await route(slipFrom("BUSY"), event);
			const runner = event === "push" ? labels.trunk : labels.fleet;
			assert.deepEqual(
				[decision.tier, decision.runner, decision.refusedBy],
				["fleet", runner, "none"],
				event,
			);
			assert.match(decision.reason, /, fleet-busy(?:;|$)/);
			assert.deepEqual(noticesIn(lines), [
				notice({
					tier: "fleet",
					runner,
					slip: "used",
					why: "fleet-busy",
					refusedBy: "none",
				}),
			]);
		}
	});

	for (const [state, why] of [
		["NO_MEMBER", "no-node"],
		["NO_CAPACITY", "no-capacity"],
	] as const)
		it(`refuses the fleet at once on ${state} and stays on GitHub-hosted, without reading the queue`, async () => {
			const { decision, lines } = await route(slipFrom(state));
			assert.deepEqual(
				[decision.tier, decision.runner, decision.refusedBy, decision.slip],
				["github", labels.github, "slip", { kind: "fallback", why }],
			);
			assert.deepEqual(warningsIn(lines), [
				`::warning title=hobo-ci-route-fallback::routing slip not used (${why}); using GitHub-hosted ${labels.github}`,
			]);
			assert.deepEqual(noticesIn(lines), [
				`::notice title=hobo-ci-route::${JSON.stringify({ v: 2, workflow: "", slip: "used", why, refusedBy: "slip" })}`,
				notice({
					tier: "github",
					runner: labels.github,
					slip: "fallback",
					why,
					refusedBy: "slip",
				}),
			]);
		});

	it("runs with nothing installed, from the files the workflows check out", () => {
		const root = resolve(import.meta.dirname, "..", "..");
		const tree = mkdtempSync(join(tmpdir(), "hobo-route-bare-"));
		try {
			for (const path of [
				"packages/ci/core/src/pool-authorization.ts",
				"scripts/ci/cache-sync.mts",
				"scripts/ci/route-runner.mts",
				"scripts/ci/runner-routing.mts",
				"scripts/ci/pool-routing.mts",
				RUNNER_ROUTING_PATH,
			]) {
				mkdirSync(dirname(join(tree, path)), { recursive: true });
				copyFileSync(join(root, path), join(tree, path));
			}
			const outputs = join(tree, "github-output");
			writeFileSync(outputs, "");
			const run = spawnSync(
				process.execPath,
				["--no-warnings", "scripts/ci/route-runner.mts", "--route", "github"],
				{
					cwd: tree,
					encoding: "utf8",
					env: {
						PATH: "",
						GITHUB_EVENT_NAME: "pull_request",
						GITHUB_REPOSITORY: "Hobo-Labs/HoBo",
						GITHUB_OUTPUT: outputs,
					},
				},
			);
			assert.equal(run.status, 0, run.stderr);
			assert.match(run.stdout, /^runner: ubuntu-24\.04 \(github\)/m);
			assert.match(readFileSync(outputs, "utf8"), /^tier=github$/m);
		} finally {
			rmSync(tree, { recursive: true, force: true });
		}
	});
});

describe("the workflows that route", () => {
	const root = resolve(import.meta.dirname, "..", "..");
	const read = (path: string) => readFileSync(join(root, path), "utf8");
	/** The files a script loads, itself included, as repository paths. */
	const loadedBy = (path: string, seen = new Set<string>()): Set<string> => {
		if (seen.has(path)) return seen;
		seen.add(path);
		for (const [, specifier = ""] of read(path).matchAll(
			/^(?:import|export)\s[^;]*?from\s+"([^"]+)"/gms,
		)) {
			if (specifier.startsWith("node:")) continue;
			assert.ok(
				specifier.startsWith("."),
				`${path} imports ${specifier}, which the route job never installs`,
			);
			loadedBy(
				relative(root, resolve(root, dirname(path), specifier)).replaceAll(
					"\\",
					"/",
				),
				seen,
			);
		}
		return seen;
	};
	const routed = readdirSync(join(root, ".github/workflows"))
		.map((name) => `.github/workflows/${name}`)
		.filter((path) => {
			const text = read(path);
			return (
				text.includes("uses: $/.github/actions/route-runner") ||
				text.includes("uses: ./.github/actions/route-runner") ||
				text.includes("uses: ./.ci-trusted/.github/actions/route-runner")
			);
		});

	// A file the script loads and a workflow does not check out stops the
	// script before it decides, and the step then falls back to GitHub-hosted.
	it("check out every file the routing script loads", () => {
		const needed = loadedBy("scripts/ci/route-runner.mts");
		assert.deepEqual([...needed].sort(), [
			"packages/ci/core/src/pool-authorization.ts",
			"scripts/ci/cache-sync.mts",
			"scripts/ci/pool-routing.mts",
			"scripts/ci/route-runner.mts",
			"scripts/ci/runner-routing.mts",
		]);
		assert.deepEqual([...routed].sort(), [
			".github/workflows/ci-deps-publish.yml",
			".github/workflows/fleet-enrollment.yml",
			".github/workflows/hobo-ci.yml",
			".github/workflows/pricing-ci.yml",
			".github/workflows/relay-deploy.yml",
			".github/workflows/release-hobo.yml",
			".github/workflows/release-pricing.yml",
			".github/workflows/release-ts-autocode.yml",
		]);
		for (const path of routed) {
			const lines = new Set(
				read(path)
					.split("\n")
					.map((line) => line.trim()),
			);
			for (const file of needed)
				assert.ok(lines.has(file), `${path} does not sparse-checkout ${file}`);
			for (const line of lines)
				assert.doesNotMatch(
					line,
					/^packages\/ci\/core\/src\/(fleet\/|runner-routing\/)/,
					path,
				);
		}
	});

	it("check out the committed routing policy", () => {
		for (const path of routed)
			assert.ok(
				read(path)
					.split("\n")
					.some((line) => line.trim() === RUNNER_ROUTING_PATH),
				`${path} does not sparse-checkout ${RUNNER_ROUTING_PATH}`,
			);
	});

	it("offer a dispatch's route as a choice", () => {
		const ci = read(".github/workflows/hobo-ci.yml");
		assert.match(
			ci,
			/ {6}route:\n {8}description: .*\n {8}type: choice\n {8}options: \[auto, fleet, local, github\]\n/,
		);
		assert.match(
			ci,
			/\n\s+- id: route\n\s+uses: .*route-runner\n\s+with:\n\s+token: \$\{\{ github\.token \}\}\n\s+route: \$\{\{ inputs\.route \|\| 'auto' \}\}/,
		);
		assert.match(
			ci,
			/Ask again before the shards[\s\S]*?id: reroute[\s\S]*?uses: .*route-runner[\s\S]*?route: \$\{\{ inputs\.route \|\| 'auto' \}\}[\s\S]*?include-own-run: "true"/,
		);
	});

	it("hand the routing step nothing about routing but what the run chose", () => {
		// The script reads the slip and runnerRouting at decision time; no
		// repository variable, input or environment variable carries them.
		const action = read(".github/actions/route-runner/action.yml");
		for (const path of [".github/actions/route-runner/action.yml", ...routed])
			assert.doesNotMatch(
				read(path),
				/fleet-state|fleet-capacity|vars\.HOBO_CI_|HOBO_CI_(ROUTE|TRUNK_RUNNER|LOCAL_RUNNER|INCLUDE_OWN_RUN|ATTESTED|FLEET_)|local-runner:|trunk-runner:|max-wait-seconds:|max-queued:/,
				path,
			);
		assert.match(action, /scripts\/ci\/route-runner\.mts/);
	});
});

describe("prepaid-only external capacity", () => {
	const config = readFileSync(
		new URL("../../.hobo/ci.json", import.meta.url),
		"utf8",
	);
	const candidate = (provider: string, label: string): ExternalCandidate => {
		const found = externalCandidates(config, [])
			.concat(
				externalCandidates(
					config,
					JSON.parse(config).runnerRouting.externalPools,
				),
			)
			.find((entry) => entry.provider === provider && entry.label === label);
		assert.ok(found, `${provider} ${label}`);
		return found;
	};

	it("offers every enabled pool and integration in committed order", () => {
		const parsed = JSON.parse(config);
		assert.deepEqual(
			externalCandidates(config, parsed.runnerRouting.externalPools).map(
				(entry) => [entry.provider, entry.label, entry.basis],
			),
			[
				["agent37", "hobo-agent37", "prepaid-wallet"],
				["arc", "hobo-arc", "prepaid-host"],
				["blacksmith", "blacksmith-2vcpu-ubuntu-2404", "metered"],
				["depot", "depot-ubuntu-24.04", "metered"],
				["jog", "jog", "prepaid-wallet"],
				["boat", "boat", "prepaid-wallet"],
			],
		);
		parsed.integrations[0].enabled = false;
		assert.ok(
			!externalCandidates(JSON.stringify(parsed), []).some(
				(entry) => entry.provider === "blacksmith",
			),
		);
	});

	it("gives the Hostinger ARC pool its own self-hosted prepaid identity", async () => {
		const parsed = JSON.parse(config);
		const [agent37Pool, arcPool] = parsed.runnerRouting.externalPools;
		assert.equal(externalPoolProvider(config, agent37Pool), "agent37");
		assert.equal(externalPoolProvider(config, arcPool), "arc");
		const arc = candidate("arc", "hobo-arc");
		assert.deepEqual(
			[arc.tier, arc.basis, arc.concurrency],
			["external", "prepaid-host", 4],
		);
		const now = () => 1_000_000_000;
		assert.deepEqual(
			await prepaidVerdict(arc, {
				observe: async () => {
					throw new Error("no wallet behind a prepaid host");
				},
				now,
				publicRepository: true,
			}),
			{ eligible: true, minutesRemaining: undefined },
		);
	});

	it("spends only verified prepaid credit or a prepaid wallet", async () => {
		const now = () => 1_000_000_000;
		const blacksmith = candidate("blacksmith", "blacksmith-2vcpu-ubuntu-2404");
		const fresh = async () => ({ minutesRemaining: 10, observedAtMs: now() });
		assert.deepEqual(
			await prepaidVerdict(blacksmith, {
				observe: fresh,
				now,
				publicRepository: true,
			}),
			{ eligible: true, minutesRemaining: 10 },
		);
		assert.deepEqual(
			await prepaidVerdict(blacksmith, { now, publicRepository: true }),
			{ eligible: false, why: "unverified" },
		);
		assert.deepEqual(
			await prepaidVerdict(blacksmith, {
				observe: async () => ({ minutesRemaining: 0, observedAtMs: now() }),
				now,
				publicRepository: true,
			}),
			{ eligible: false, why: "exhausted" },
		);
		assert.deepEqual(
			await prepaidVerdict(blacksmith, {
				observe: async () => ({ minutesRemaining: 5, observedAtMs: now() + 1 }),
				now,
				publicRepository: true,
			}),
			{ eligible: false, why: "stale" },
		);
		assert.deepEqual(
			await prepaidVerdict(blacksmith, {
				observe: async () => ({ minutesRemaining: 1.5, observedAtMs: now() }),
				now,
				publicRepository: true,
			}),
			{ eligible: false, why: "observer-failed" },
		);
		assert.deepEqual(
			await prepaidVerdict(candidate("agent37", "hobo-agent37"), {
				now,
				publicRepository: true,
			}),
			{ eligible: true, minutesRemaining: undefined },
		);
		assert.deepEqual(
			await prepaidVerdict(candidate("agent37", "hobo-agent37"), {
				observe: async () => ({ minutesRemaining: 0, observedAtMs: now() }),
				now,
				publicRepository: true,
			}),
			{ eligible: false, why: "exhausted" },
		);
		assert.deepEqual(
			await prepaidVerdict(candidate("jog", "jog"), {
				observe: fresh,
				now,
				publicRepository: true,
			}),
			{ eligible: false, why: "public-repository" },
		);
	});

	it("spreads work to the pool with the most idle runners, then the most prepaid minutes", () => {
		const boat = candidate("boat", "boat");
		const depot = candidate("depot", "depot-ubuntu-24.04");
		const agent37 = candidate("agent37", "hobo-agent37");
		assert.deepEqual(
			rankExternalCapacity([
				{ candidate: agent37, idleRunners: 1, minutesRemaining: undefined },
				{ candidate: boat, idleRunners: 3, minutesRemaining: 10 },
				{ candidate: depot, idleRunners: 3, minutesRemaining: 900 },
			]).map((entry) => entry.candidate.provider),
			["depot", "boat", "agent37"],
		);
		assert.deepEqual(
			rankExternalCapacity([
				{ candidate: boat, idleRunners: 1, minutesRemaining: 10 },
				{ candidate: depot, idleRunners: 1, minutesRemaining: 10 },
			]).map((entry) => entry.candidate.provider),
			["boat", "depot"],
		);
	});
});

describe("pool health from CI telemetry", () => {
	const label = "hobo-arc";
	const abandoned = (waited: number, ago: number): SeenJob => ({
		runId: 2,
		labels: [label],
		createdAtMs: NOW - (ago + waited) * 1000,
		abandonedAtMs: NOW - ago * 1000,
	});
	const health = (jobs: readonly SeenJob[]) =>
		poolHealth(jobs, label, NOW, DEFAULT_MAX_WAIT_SECONDS);

	it("gives a pool no runner has been seen on only a trial share of traffic", () => {
		assert.deepEqual(
			[health([]).state, health([]).trafficShare],
			["unproven", UNPROVEN_POOL_TRAFFIC_SHARE],
		);
	});

	it("gives a pool that picks jobs up on time all of its traffic", () => {
		const jobs = [taken(label, 5, 60), taken(label, 10, 600)];
		assert.deepEqual(
			[health(jobs).state, health(jobs).trafficShare],
			["healthy", 1],
		);
	});

	it("cuts a spotty pool's share to the fraction of jobs it picked up on time", () => {
		const jobs = [
			taken(label, 5, 60),
			taken(label, DEFAULT_MAX_WAIT_SECONDS + 30, 300),
			taken(label, DEFAULT_MAX_WAIT_SECONDS + 30, 900),
			abandoned(DEFAULT_MAX_WAIT_SECONDS + 600, 1800),
		];
		assert.deepEqual(
			[health(jobs).state, health(jobs).trafficShare],
			["degraded", 0.25],
		);
	});

	it("takes all traffic off a pool with a job, such as its probe, waiting past the limit", () => {
		const jobs = [taken(label, 5, 60), waiting(label, 3 * 60 * 60)];
		assert.deepEqual(
			[
				health(jobs).state,
				health(jobs).trafficShare,
				health(jobs).stuckWaiting,
			],
			["down", 0, 1],
		);
	});

	const refused = (ago: number): SeenJob => ({
		...taken(label, 5, ago + 10),
		finished: true,
		failedAtStartMs: NOW - ago * 1000,
	});
	const sustained = (ago: number): SeenJob => ({
		...taken(label, 5, ago),
		finished: true,
	});

	it("takes all traffic off a pool whose runners keep failing jobs as they start", () => {
		const jobs = [
			sustained(1800),
			...Array.from({ length: FAILED_AT_START_LIMIT }, (_, index) =>
				refused(60 + index * 60),
			),
		];
		assert.deepEqual(
			[
				health(jobs).state,
				health(jobs).trafficShare,
				health(jobs).failedAtStart,
			],
			["down", 0, FAILED_AT_START_LIMIT],
		);
	});

	it("keeps a pool that refused one start but has sustained a job since", () => {
		const jobs = [refused(900), refused(600), sustained(120)];
		assert.equal(health(jobs).state, "healthy");
		assert.equal(health([sustained(1800), refused(60)]).state, "healthy");
	});

	it("marks a job that failed within the start window as refused at start", () => {
		const at = (secondsAgo: number) =>
			new Date(NOW - secondsAgo * 1000).toISOString();
		const job = (seconds: number, conclusion: string) => ({
			run_id: 4,
			status: "completed",
			conclusion,
			labels: ["boat"],
			runner_name: "ref-1-ci-HoBo-1",
			created_at: at(1000),
			started_at: at(900),
			completed_at: at(900 - seconds),
		});
		assert.deepEqual(
			seenJobs({
				jobs: [
					job(5, "failure"),
					job(FAILED_AT_START_SECONDS + 1, "failure"),
					job(5, "success"),
				],
			}).map((seen) => seen.failedAtStartMs),
			[NOW - 895 * 1000, undefined, undefined],
		);
	});

	it("keeps a pool down after it abandoned a job until a runner picks one up on time again", () => {
		const down = [
			taken(label, 5, 1200),
			abandoned(DEFAULT_MAX_WAIT_SECONDS + 60, 300),
		];
		assert.equal(health(down).state, "down");
		const recovered = [...down, taken(label, 5, 60)];
		assert.deepEqual(
			[health(recovered).state, health(recovered).trafficShare],
			["degraded", 2 / 3],
		);
	});

	it("forgets evidence older than the slow-pickup memory", () => {
		const old = SLOW_PICKUP_MEMORY_SECONDS + 60;
		assert.equal(
			health([taken(label, DEFAULT_MAX_WAIT_SECONDS + 30, old)]).state,
			"unproven",
		);
	});

	it("samples each run's admission deterministically and close to uniformly", () => {
		assert.equal(trafficSample("123", label), trafficSample("123", label));
		const samples = Array.from({ length: 2000 }, (_, run) =>
			trafficSample(String(46_700_000_000 + run), label),
		);
		assert.ok(samples.every((sample) => sample >= 0 && sample < 1));
		const share = samples.filter((sample) => sample < 0.25).length / 2000;
		assert.ok(share > 0.2 && share < 0.3, String(share));
	});
});

describe("reading GitHub within the shared GITHUB_TOKEN budget", () => {
	it("repeats an unchanged page as a conditional request and reuses the body on 304", async () => {
		const sent: (string | null)[] = [];
		let version = 1;
		const read = githubReader(
			"https://api.github.com",
			"token",
			async (_url, init) => {
				const match = new Headers(init?.headers).get("if-none-match");
				sent.push(match);
				if (match === `"v${version}"`)
					return new Response(null, { status: 304 });
				return Response.json(
					{ version },
					{ headers: { etag: `"v${version}"` } },
				);
			},
		);
		assert.deepEqual(await read("/repos/o/r/actions/runs"), { version: 1 });
		assert.deepEqual(await read("/repos/o/r/actions/runs"), { version: 1 });
		version = 2;
		assert.deepEqual(await read("/repos/o/r/actions/runs"), { version: 2 });
		assert.deepEqual(sent, [null, '"v1"', '"v1"']);
		await assert.rejects(
			githubReader("https://api.github.com", "token", async () =>
				Response.json({}, { status: 403 }),
			)("/x"),
			/GitHub answered 403/u,
		);
	});
});
