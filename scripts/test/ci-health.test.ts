import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { deflateRawSync } from "node:zlib";
import {
	ABSENT_SLIP_WHYS,
	createHttp,
	evaluate,
	type HealthReport,
	h2Breaches,
	type JsonValue,
	MAX_RUNS,
	main,
	PAID_HOSTED_LABELS,
	type PreviousReport,
	paidMinutes,
	parseAnnotations,
	parseJobs,
	parseJson,
	parsePreviousReport,
	parseRelayOrigin,
	parseRouteNotice,
	parseRuns,
	REQUEST_BUDGET,
	type RelayFreshness,
	type RunPages,
	readJsonFromZip,
	renderReport,
	routeEvidence,
	signalH1,
	signalH6,
	signalH11,
	type WindowData,
	type WorkflowJob,
} from "../ci/ci-health.mts";
import { ABSENT_SLIP_WHYS as ROUTE_ABSENT_SLIP_WHYS } from "../ci/route-runner.mts";

type Recorded = Readonly<{
	now: string;
	runs: readonly JsonValue[];
	jobs: Readonly<Record<string, readonly JsonValue[]>>;
	annotations: Readonly<Record<string, readonly JsonValue[]>>;
}>;

const fixtureDir = join(import.meta.dirname, "fixtures", "ci-health");
function load(name: string): Recorded {
	return JSON.parse(readFileSync(join(fixtureDir, name), "utf8")) as Recorded;
}
const clear = load("clear-window.json");
const breach = load("breach-window.json");

const REPOSITORY = "Hobo-Labs/HoBo";
const THRESHOLDS = { stallMinutes: 30, paidMinutesPerWindow: 150 };

function pagesOf(recorded: Recorded): RunPages[] {
	return parseRuns({ workflow_runs: recorded.runs }).map((run) => {
		const jobs = parseJobs({ jobs: recorded.jobs[String(run.id)] ?? [] });
		const annotations = new Map(
			jobs.map((job) => [
				job.id,
				parseAnnotations(recorded.annotations[String(job.id)] ?? []),
			]),
		);
		return { run, jobs, annotations };
	});
}

const relayUnread: RelayFreshness = {
	kind: "unknown",
	why: "/healthz answered 404",
};

const relayStale: RelayFreshness = {
	kind: "known",
	served: "fb885802b7".padEnd(40, "0"),
	branch: "main",
	behindBy: 40,
	relayFiles: ["apps/relay/src/entry.ts"],
};

function windowOf(recorded: Recorded, relay: RelayFreshness): WindowData {
	return { runs: pagesOf(recorded), relay };
}

function report(
	recorded: Recorded,
	previous: PreviousReport | undefined = undefined,
	relay: RelayFreshness = relayUnread,
): HealthReport {
	return evaluate({
		repository: REPOSITORY,
		data: windowOf(recorded, relay),
		windowStart: "2026-11-12T10:00:00.000Z",
		windowEnd: recorded.now,
		nowMs: Date.parse(recorded.now),
		thresholds: THRESHOLDS,
		previous,
		truncated: false,
		requests: 0,
		dryRun: false,
	});
}

const clearReport = report(clear);
const breachReport = report(breach, undefined, relayStale);

describe("the relay ci-health probes", () => {
	it("is the environment's relayOrigin, else HoBo's CI relay, else HoBo's relay", () => {
		const ci = (environment: string) =>
			`{"defaultEnvironment":"ci","environments":{"ci":${environment}}}`;
		const hobo =
			'{"relay":{"origin":"https://hobo.example","ci":"https://ci.example"}}';
		assert.equal(
			parseRelayOrigin(ci('{"relayOrigin":"https://own.example"}'), hobo),
			"https://own.example",
		);
		assert.equal(parseRelayOrigin(ci("{}"), hobo), "https://ci.example");
		assert.equal(
			parseRelayOrigin(ci("{}"), '{"relay":{"origin":"https://hobo.example"}}'),
			"https://hobo.example",
		);
		assert.equal(parseRelayOrigin(ci("{}"), ""), undefined);
	});
});

describe("ci-health signals from recorded pages", () => {
	it("H8 counts hosted Ubuntu images and RelayRunner overflow without counting a self-hosted label match", () => {
		const job = (label: string): WorkflowJob => ({
			id: 1,
			name: "Publish GHCR OCI images",
			status: "completed",
			conclusion: "success",
			labels: [label],
			runnerName: "GitHub Actions 1000190338",
			htmlUrl: "https://github.com/Hobo-Labs/HoBo/actions/runs/1/job/1",
			createdAt: "2026-12-07T00:00:00Z",
			startedAt: "2026-12-07T00:00:00Z",
			completedAt: "2026-12-07T00:04:01Z",
		});
		assert.ok(PAID_HOSTED_LABELS.has("ubuntu-26.04"));
		assert.equal(paidMinutes(job("ubuntu-24.04")), 5);
		assert.equal(paidMinutes(job("ubuntu-26.04")), 5);
		assert.equal(paidMinutes(job("ubuntu-latest")), 5);
		assert.equal(
			paidMinutes({ ...job("ubuntu-latest"), name: "PR impact gate" }),
			5,
		);
		assert.equal(
			paidMinutes({ ...job("ubuntu-24.04"), runnerName: "hobo-local" }),
			0,
		);
		assert.equal(paidMinutes(job("hobo")), 0);
	});

	it("H1 is clear when no route step fell back", () => {
		assert.equal(clearReport.signals.H1.state, "clear");
	});
	it("H1 breaches on a hobo-ci-route-fallback warning", () => {
		assert.equal(breachReport.signals.H1.state, "breach");
		assert.match(
			breachReport.signals.H1.evidence[0] ?? "",
			/runs\/201: runner routing did not run/,
		);
	});

	it("H2 is clear when every routing slip read was used", () => {
		assert.equal(clearReport.signals.H2.state, "clear");
		assert.equal(
			clearReport.signals.H2.summary,
			"0 of 3 routing slips unusable",
		);
	});
	it("H2 breaches when every one of at least 5 slip reads could not be used, and leaves an absent slip to H3", () => {
		assert.equal(breachReport.signals.H2.state, "breach");
		assert.equal(
			breachReport.signals.H2.summary,
			"7 of 7 routing slips unusable",
		);
		assert.match(
			breachReport.signals.H2.evidence[0] ?? "",
			/: the routing slip was not read in time$/,
		);
	});
	it("H2 counts more than 5% of at least 20, or all of at least 5", () => {
		assert.equal(h2Breaches(1, 20), false);
		assert.equal(h2Breaches(2, 20), true);
		assert.equal(h2Breaches(4, 4), false);
		assert.equal(h2Breaches(5, 5), true);
		assert.equal(h2Breaches(1, 19), false);
	});

	it("H3 is clear when every route job found a current slip", () => {
		assert.equal(clearReport.signals.H3.state, "clear");
	});
	it("H3 breaches on a route notice that found no routing slip", () => {
		assert.equal(breachReport.signals.H3.state, "breach");
		assert.deepEqual(breachReport.signals.H3.evidence, [
			"https://github.com/Hobo-Labs/HoBo/actions/runs/202",
		]);
	});

	it("counts each refused slip by the reason the route job gave (ADR-0181, 4)", () => {
		assert.deepEqual(clearReport.slipRefusals, { total: 0, byReason: {} });
		assert.equal(breachReport.slipRefusals.total, 8);
		assert.equal(breachReport.slipRefusals.byReason["no routing slip"], 1);
		assert.equal(
			Object.values(breachReport.slipRefusals.byReason).reduce(
				(sum, count) => sum + count,
				0,
			),
			8,
		);
		assert.match(breachReport.signals.H3.summary, /\(no routing slip 1\)$/);
		assert.match(
			renderReport(breachReport),
			/Routing slip refusals: 8 \(.*no routing slip 1.*\)\./,
		);
		assert.match(renderReport(clearReport), /Routing slip refusals: none\./);
	});

	it("H6 is clear when fleet jobs waited under the limit, and the main gate's concurrency wait does not count", () => {
		assert.equal(clearReport.signals.H6.state, "clear");
	});
	it("H6 breaches on a shard that waited 36 minutes and a job still queued past the limit (ARC down or over-declared; a block between route and plan)", () => {
		assert.equal(breachReport.signals.H6.state, "breach");
		assert.equal(breachReport.signals.H6.evidence.length, 2);
		assert.match(
			breachReport.signals.H6.evidence[0] ?? "",
			/shard 5 waited 36 min/,
		);
		assert.match(
			breachReport.signals.H6.evidence[1] ?? "",
			/\(finish\) waited 45 min/,
		);
	});

	it("H6 counts a former fleet-probe name once that workflow is gone (#2027)", () => {
		const nowMs = Date.parse("2026-11-14T11:00:00Z");
		const job = (id: number, name: string): WorkflowJob => ({
			id,
			name,
			status: "completed",
			conclusion: "success",
			labels: ["hobo"],
			runnerName: "hobo-runner-gz6hl",
			htmlUrl: `https://github.com/Hobo-Labs/HoBo/actions/runs/1/job/${id}`,
			createdAt: "2026-11-14T10:05:16Z",
			startedAt: "2026-11-14T10:55:24Z",
			completedAt: "2026-11-14T10:55:26Z",
		});
		const run = (jobs: readonly WorkflowJob[]): RunPages => ({
			run: {
				id: 1,
				htmlUrl: "https://github.com/Hobo-Labs/HoBo/actions/runs/1",
				createdAt: "2026-11-14T10:05:15Z",
			},
			jobs,
			annotations: new Map(),
		});
		const probe = signalH6([run([job(1, "hobo picks a job up")])], nowMs, 30);
		assert.equal(probe.state, "breach");
		assert.deepEqual(probe.evidence, [
			"https://github.com/Hobo-Labs/HoBo/actions/runs/1/job/1: hobo picks a job up waited 50 min for hobo",
		]);
		const routed = signalH6(
			[run([job(1, "hobo picks a job up"), job(2, "Workspace shard 1")])],
			nowMs,
			30,
		);
		assert.equal(routed.state, "breach");
		assert.deepEqual(routed.evidence, [
			"https://github.com/Hobo-Labs/HoBo/actions/runs/1/job/1: hobo picks a job up waited 50 min for hobo",
			"https://github.com/Hobo-Labs/HoBo/actions/runs/1/job/2: Workspace shard 1 waited 50 min for hobo",
		]);
	});

	it("H6 leaves out the main full gate, and still counts routed work on that label", () => {
		const nowMs = Date.parse("2026-11-14T11:00:00Z");
		const job = (id: number, name: string): WorkflowJob => ({
			id,
			name,
			status: "completed",
			conclusion: "success",
			labels: ["hobo"],
			runnerName: "hobo-runner-gz6hl",
			htmlUrl: `https://github.com/Hobo-Labs/HoBo/actions/runs/1/job/${id}`,
			createdAt: "2026-11-14T10:05:16Z",
			startedAt: "2026-11-14T10:55:24Z",
			completedAt: "2026-11-14T10:55:26Z",
		});
		const run = (jobs: readonly WorkflowJob[]): RunPages => ({
			run: {
				id: 1,
				htmlUrl: "https://github.com/Hobo-Labs/HoBo/actions/runs/1",
				createdAt: "2026-11-14T10:05:15Z",
			},
			jobs,
			annotations: new Map(),
		});
		assert.equal(
			signalH6([run([job(1, "Main full gate")])], nowMs, 30).state,
			"clear",
		);
		const routed = signalH6(
			[run([job(1, "Main full gate"), job(2, "Workspace shard 1")])],
			nowMs,
			30,
		);
		assert.equal(routed.state, "breach");
		assert.deepEqual(routed.evidence, [
			"https://github.com/Hobo-Labs/HoBo/actions/runs/1/job/2: Workspace shard 1 waited 50 min for hobo",
		]);
	});

	it("H6 counts confirmed local disconnects even under a GitHub-hosted label", () => {
		const [page] = pagesOf(clear);
		const job = page?.jobs[0];
		assert.ok(page && job);
		const localJob: WorkflowJob = {
			...job,
			conclusion: "failure",
			labels: ["ubuntu-24.04"],
			runnerName: "hobo-local-1796512541",
		};
		const data: RunPages = {
			...page,
			jobs: [localJob],
			annotations: new Map(),
		};
		const nowMs = Date.parse(clear.now);
		assert.equal(signalH6([data], nowMs, 30).state, "clear");
		const result = signalH6(
			[
				{
					...data,
					annotations: new Map([
						[
							job.id,
							[
								{
									level: "failure",
									title: "",
									message:
										"The self-hosted runner lost communication with the server.",
								},
							],
						],
					]),
				},
			],
			nowMs,
			30,
		);
		assert.equal(result.state, "breach");
		assert.equal(result.summary, "1 local runner disconnect");
		assert.match(result.evidence[0] ?? "", /hobo-local-1796512541/);
	});

	it("H8 is clear under the paid-minutes limit, leaving out the route job", () => {
		assert.equal(clearReport.signals.H8.state, "clear");
		assert.equal(clearReport.paidMinutes.total, 39);

		assert.equal(clearReport.paidMinutes.byRefusal.pin, 39);
	});
	it("H8 breaches over the limit, split by what refused the fleet", () => {
		assert.equal(breachReport.signals.H8.state, "breach");
		assert.equal(breachReport.paidMinutes.total, 160);
		assert.equal(breachReport.paidMinutes.byRefusal.fallback, 160);
		assert.deepEqual(breachReport.signals.H8.evidence, [
			"https://github.com/Hobo-Labs/HoBo/actions/runs/209/job/2092: Main full gate used 60 paid minutes",
			"https://github.com/Hobo-Labs/HoBo/actions/runs/209/job/2093: Main workspace test shard 0 used 50 paid minutes",
			"https://github.com/Hobo-Labs/HoBo/actions/runs/209/job/2094: Main workspace test shard 1 used 49 paid minutes",
			"https://github.com/Hobo-Labs/HoBo/actions/runs/209/job/2095: PR impact gate used 1 paid minute",
		]);
	});

	it("computes no reporter or allowance signal: the status route they read is retired (ADR-0181)", () => {
		assert.deepEqual(Object.keys(clearReport.signals), [
			"H1",
			"H2",
			"H3",
			"H6",
			"H8",
			"H11",
		]);
		assert.equal("statusRoute" in clearReport, false);
		assert.equal("statusWhy" in clearReport, false);
		assert.deepEqual(
			parsePreviousReport(
				parseJson(
					'{"windowEnd":"2026-11-12T10:00:00.000Z","statusRoute":"unknown"}',
				),
				Date.parse(clear.now),
			),
			{ windowEnd: "2026-11-12T10:00:00.000Z" },
		);
	});

	it("H11 is unknown, not a breach, when the relay names no commit", () => {
		assert.equal(clearReport.signals.H11.state, "unknown");
		assert.equal(clearReport.outcome, "clear");
	});
	it("H11 is clear while no later commit changed the relay's sources", () => {
		const result = signalH11({
			kind: "known",
			served: "a".repeat(40),
			branch: "main",
			behindBy: 3,
			relayFiles: [],
		});
		assert.equal(result.state, "clear");
		assert.match(result.summary, /3 later commits on main changed none/);
	});
	it("H11 breaches when the served commit lags a change to the relay's sources", () => {
		const result = signalH11(relayStale);
		assert.equal(result.state, "breach");
		assert.match(result.summary, /^the relay serves fb885802b700, behind main/);
		assert.match(result.summary, /hobo ci deploy/);
		assert.deepEqual(result.evidence, ["apps/relay/src/entry.ts"]);
	});

	it("the clear window breaches nothing; the breach window breaches every signal", () => {
		assert.equal(clearReport.outcome, "clear");
		assert.equal(breachReport.outcome, "breach");
		for (const [signal, result] of Object.entries(breachReport.signals))
			assert.equal(result.state, "breach", signal);
	});
});

describe("ci-health readers", () => {
	it("reads a route notice and ignores anything else", () => {
		assert.deepEqual(
			parseRouteNotice(
				'{"v":2,"workflow":"hobo-ci.yml","slip":"refused","why":"no routing slip","refusedBy":"slip"}',
			),
			{ slip: "refused", why: "no routing slip", refusedBy: "slip" },
		);
		assert.equal(parseRouteNotice("not json"), undefined);
		assert.equal(
			parseRouteNotice('{"v":2,"slip":"unknown","refusedBy":"none"}'),
			undefined,
		);
		assert.equal(
			parseRouteNotice(
				'{"v":1,"workflow":"hobo-ci.yml","tier":"fleet","runner":"hobo","relay":"verdict","why":"","refusedBy":"none"}',
			),
			undefined,
		);
		assert.equal(parseRouteNotice('{"v":2,"relay":"verdict"}'), undefined);
	});
	it("uses the route script's reasons for an absent slip", () => {
		assert.deepEqual([...ABSENT_SLIP_WHYS], [...ROUTE_ABSENT_SLIP_WHYS]);
	});
	it("distinguishes an explicit slip refusal from the route script failing", () => {
		const [run] = parseRuns({ workflow_runs: [breach.runs[0] ?? null] });
		assert.ok(run);
		const jobs = parseJobs({ jobs: breach.jobs[String(run.id)] ?? [] });
		const routeJob = jobs.find((job) => job.name === "Route runners");
		assert.ok(routeJob);
		const fault = {
			path: ".github",
			start_line: 1,
			end_line: 1,
			annotation_level: "warning",
			title: "hobo-ci-route-fallback",
			message: "runner routing failed; refusing dispatch",
			raw_details: "",
		};
		const refused = {
			...fault,
			annotation_level: "notice",
			title: "hobo-ci-route",
			message: JSON.stringify({
				v: 2,
				slip: "refused",
				why: "no routing slip",
				refusedBy: "slip",
			}),
		};
		const evidence = (events: (typeof fault)[]) =>
			routeEvidence({
				run,
				jobs,
				annotations: new Map([[routeJob.id, parseAnnotations(events)]]),
			});
		assert.deepEqual(evidence([fault]).fallbacks, [fault.message]);
		assert.deepEqual(evidence([refused, fault]).fallbacks, []);
	});
	it("keeps a hosted capacity fallback in paid routing evidence without raising H1", () => {
		const [page] = pagesOf(breach);
		assert.ok(page);
		const routeJob = page.jobs.find((job) => job.name === "Route runners");
		assert.ok(routeJob);
		const warning =
			"merge-group Fabric found no healthy fleet capacity; falling back to ubuntu-24.04";
		const evidence = routeEvidence({
			...page,
			annotations: new Map([
				[
					routeJob.id,
					[
						{
							level: "warning",
							title: "hobo-ci-route-fallback",
							message: warning,
						},
						{
							level: "notice",
							title: "hobo-ci-route",
							message:
								'{"v":2,"slip":"unasked","why":"batch","refusedBy":"queue"}',
						},
					],
				],
			]),
		});
		assert.deepEqual(evidence.fallbacks, [warning]);
		assert.equal(signalH1([evidence]).state, "clear");
	});
	it("raises H1 for failed RelayRunner jobs without treating failed workloads or cancelled relays as routing failures", () => {
		const [page] = pagesOf(clear);
		assert.ok(page);
		const jobs = parseJobs({
			jobs: [
				{
					id: 1,
					name: "relay-scripts-tests / RelayRunner",
					status: "completed",
					conclusion: "failure",
					html_url: `${page.run.htmlUrl}/job/1`,
				},
				{
					id: 2,
					name: "Lanes lanes-1 / relay-lane / RelayRunner",
					status: "completed",
					conclusion: "timed_out",
				},
				{
					id: 3,
					name: "relay-workspace_tests / RelayRunner",
					status: "completed",
					conclusion: "cancelled",
				},
				{
					id: 4,
					name: "relay-ci-runner-image",
					status: "completed",
					conclusion: "skipped",
				},
				{
					id: 5,
					name: "Scripts tests",
					status: "completed",
					conclusion: "failure",
				},
			],
		});
		const result = signalH1([routeEvidence({ ...page, jobs })]);
		assert.equal(result.state, "breach");
		assert.equal(result.summary, "2 routing failures in 1 run");
		assert.deepEqual(result.evidence, [
			`${page.run.htmlUrl}/job/1: relay-scripts-tests / RelayRunner finished with failure`,
			`${page.run.htmlUrl}: Lanes lanes-1 / relay-lane / RelayRunner finished with timed_out`,
		]);
		assert.equal(
			signalH1([routeEvidence({ ...page, jobs: jobs.slice(2) })]).state,
			"clear",
		);
	});

	it("reads the relay origin from the committed configuration, https only", () => {
		assert.equal(
			parseRelayOrigin(
				readFileSync(join(import.meta.dirname, "../../.hobo/ci.json"), "utf8"),
				readFileSync(
					join(import.meta.dirname, "../../.hobo/hobo.json"),
					"utf8",
				),
			),
			"https://hobo-ci.vercel.app",
		);
		assert.equal(
			parseRelayOrigin(
				'{"defaultEnvironment":"a","environments":{"a":{"relayOrigin":"http://x.test"}}}',
				"",
			),
			undefined,
		);
	});
	it("reads the report from an uploaded artifact's zip", () => {
		const body = { windowEnd: "2026-11-12T10:00:00.000Z" };
		assert.deepEqual(
			readJsonFromZip(zipOf("ci-health-report.json", JSON.stringify(body))),
			body,
		);
		assert.equal(readJsonFromZip(Buffer.from("not a zip")), undefined);
	});
	it("ignores a previous window that ends in the future", () => {
		const now = Date.parse("2026-11-12T12:00:00Z");
		assert.equal(
			parsePreviousReport(
				parseJson('{"windowEnd":"2026-11-12T13:00:00Z"}'),
				now,
			),
			undefined,
		);
		assert.equal(
			parsePreviousReport(
				parseJson('{"windowEnd":"2026-11-12T11:00:00Z"}'),
				now,
			)?.windowEnd,
			"2026-11-12T11:00:00.000Z",
		);
	});
});

function zipOf(name: string, text: string): Buffer {
	const data = Buffer.from(text);
	const packed = deflateRawSync(data);
	const nameBytes = Buffer.from(name);
	const local = Buffer.alloc(30);
	local.writeUInt32LE(0x04034b50, 0);
	local.writeUInt16LE(20, 4);
	local.writeUInt16LE(8, 8);
	local.writeUInt32LE(packed.length, 18);
	local.writeUInt32LE(data.length, 22);
	local.writeUInt16LE(nameBytes.length, 26);
	const central = Buffer.alloc(46);
	central.writeUInt32LE(0x02014b50, 0);
	central.writeUInt16LE(20, 6);
	central.writeUInt16LE(8, 10);
	central.writeUInt32LE(packed.length, 20);
	central.writeUInt32LE(data.length, 24);
	central.writeUInt16LE(nameBytes.length, 28);
	central.writeUInt32LE(0, 42);
	const centralAt = local.length + nameBytes.length + packed.length;
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(1, 8);
	end.writeUInt16LE(1, 10);
	end.writeUInt32LE(central.length + nameBytes.length, 12);
	end.writeUInt32LE(centralAt, 16);
	return Buffer.concat([local, nameBytes, packed, central, nameBytes, end]);
}

type Call = Readonly<{ method: string; url: string; body: string }>;

type ApiOptions = Readonly<{
	previous?: Buffer;
	rateLimitAt?: RegExp;
	oneBadGatewayAt?: RegExp;
	openIssues?: readonly JsonValue[];
	refuseAssignees?: boolean;
	relay?: Readonly<{
		served: string;
		aheadBy: number;
		files: readonly string[];
	}>;
}>;

function json(value: JsonValue, status = 200): Response {
	return new Response(JSON.stringify(value), {
		status,
		headers: { "content-type": "application/json" },
	});
}

function fakeApi(
	recorded: Recorded,
	options: ApiOptions,
	calls: Call[],
): typeof fetch {
	const answer = (url: string, method: string, body: string): Response => {
		if (options.rateLimitAt?.test(url))
			return new Response("{}", {
				status: 403,
				headers: { "x-ratelimit-remaining": "0" },
			});
		const path = url.replace("https://api.github.com", "");
		if (path.includes("/actions/artifacts?"))
			return json({
				artifacts: options.previous
					? [
							{
								expired: false,
								archive_download_url:
									"https://api.github.com/repos/Hobo-Labs/HoBo/actions/artifacts/9/zip",
							},
						]
					: [],
			});
		if (path.endsWith("/artifacts/9/zip"))
			return new Response(
				options.previous ? new Uint8Array(options.previous) : null,
			);
		const start =
			(Number(new URL(url).searchParams.get("page") ?? 1) - 1) * 100;
		if (path.includes("/actions/runs?"))
			return json({
				total_count: recorded.runs.length,
				workflow_runs: recorded.runs.slice(start, start + 100),
			});
		const jobs = /\/actions\/runs\/(\d+)\/jobs/.exec(path)?.[1];
		if (jobs) {
			const rows = recorded.jobs[jobs] ?? [];
			return json({
				total_count: rows.length,
				jobs: rows.slice(start, start + 100),
			});
		}
		const notes = /\/check-runs\/(\d+)\/annotations/.exec(path)?.[1];
		if (notes) return json(recorded.annotations[notes] ?? []);
		if (options.relay && url === "https://hobo-ci.vercel.app/healthz")
			return json({ ok: true, commit: options.relay.served });
		if (options.relay && path === "/repos/Hobo-Labs/HoBo")
			return json({ default_branch: "main" });
		if (
			options.relay &&
			path === `/repos/Hobo-Labs/HoBo/compare/${options.relay.served}...main`
		)
			return json({
				status: options.relay.aheadBy > 0 ? "behind" : "identical",
				ahead_by: options.relay.aheadBy,
				files: options.relay.files.map((filename) => ({ filename })),
			});
		if (method === "GET" && path.includes("/issues?"))
			return json(options.openIssues ?? []);
		if (method === "POST" && /\/issues\/\d+\/comments$/.test(path))
			return json({ id: 1 }, 201);
		if (method === "POST" && path.endsWith("/issues"))
			return options.refuseAssignees && body.includes('"assignees"')
				? json({ message: "Validation Failed" }, 422)
				: json({ number: 77 }, 201);
		return json({ message: "Not Found" }, 404);
	};
	return async (input, init) => {
		const url = String(input);
		const method = init?.method ?? "GET";
		const body = String(init?.body ?? "");
		const failOnce =
			options.oneBadGatewayAt?.test(url) &&
			!calls.some((call) => call.url === url);
		calls.push({ method, url, body });
		if (failOnce) return json({}, 502);
		return answer(url, method, body);
	};
}

type Outcome = Readonly<{
	code: number;
	calls: readonly Call[];
	report: HealthReport;
	log: string;
}>;

async function runMain(
	recorded: Recorded,
	options: ApiOptions = {},
	argv: readonly string[] = [],
	env: Readonly<Record<string, string>> = {},
): Promise<Outcome> {
	const dir = mkdtempSync(join(tmpdir(), "ci-health-"));
	const calls: Call[] = [];
	const lines: string[] = [];
	const reportPath = join(dir, "report.json");
	try {
		const code = await main(
			argv,
			{
				GITHUB_REPOSITORY: REPOSITORY,
				GITHUB_TOKEN: "test-token",
				CI_HEALTH_REPORT_PATH: reportPath,
				...env,
			},
			{
				fetch: fakeApi(recorded, options, calls),
				now: () => Date.parse(recorded.now),
				log: (line) => lines.push(line),
				relayConfig: '{"defaultEnvironment":"ci","environments":{"ci":{}}}',
				hoboConfig: '{"relay":{"origin":"https://hobo-ci.vercel.app"}}',
				relayInputs: '["apps/relay","packages/internal/core/kernel"]',
			},
		);
		return {
			code,
			calls,
			report: JSON.parse(readFileSync(reportPath, "utf8")) as HealthReport,
			log: lines.join("\n"),
		};
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

type SentIssue = Readonly<{
	title: string;
	labels: readonly string[];
	assignees?: readonly string[];
}>;

function issuesOpened(calls: readonly Call[]): SentIssue[] {
	return calls
		.filter((call) => call.method === "POST" && call.url.endsWith("/issues"))
		.map((call) => JSON.parse(call.body) as SentIssue);
}

function largestWindow(count: number, legacyRuns = count): Recorded {
	const [run] = clear.runs;
	const [route, plan] = clear.jobs["101"] ?? [];
	assert.ok(run && route && plan);
	const runs: JsonValue[] = [];
	const jobs: Record<string, readonly JsonValue[]> = {};
	const annotations: Record<string, readonly JsonValue[]> = {};
	for (let index = 0; index < count; index += 1) {
		const id = 5000 + index;
		runs.push({ ...Object(run), id });
		if (index >= legacyRuns) continue;
		jobs[String(id)] = [
			{ ...Object(route), id: id * 10 + 1 },
			{ ...Object(plan), id: id * 10 + 2 },
		];
		annotations[String(id * 10 + 1)] = clear.annotations["1011"] ?? [];
		annotations[String(id * 10 + 2)] = clear.annotations["1012"] ?? [];
	}
	return { ...clear, runs, jobs, annotations };
}

const zipped = (body: string): Buffer => zipOf("ci-health-report.json", body);

describe("ci-health run", () => {
	it("a clear window exits 0, opens nothing and uploads a report whose window ends now", async () => {
		const result = await runMain(clear);
		assert.equal(result.code, 0);
		assert.equal(result.report.outcome, "clear");
		assert.equal(result.report.windowEnd, "2026-11-12T12:00:00.000Z");
		assert.equal(result.report.windowStart, "2026-11-12T10:00:00.000Z");
		for (const call of result.calls)
			assert.match(
				call.url,
				/^https:\/\/(?:api\.github\.com\/|hobo-ci\.vercel\.app\/healthz$)/,
			);
		assert.equal(
			result.calls.filter((call) => call.method === "POST").length,
			0,
		);
	});

	it("starts where the newest uploaded report's window ended", async () => {
		const result = await runMain(clear, {
			previous: zipped('{"windowEnd":"2026-11-12T10:30:00.000Z"}'),
		});
		assert.equal(result.report.windowStart, "2026-11-12T10:30:00.000Z");
		const runsCall = result.calls.find((call) =>
			call.url.includes("/actions/runs?"),
		);
		assert.match(
			decodeURIComponent(runsCall?.url ?? ""),
			/created=2026-11-12T10:30:00\.000Z\.\.2026-11-12T12:00:00\.000Z/,
		);
	});

	it("a breach opens one issue per signal, labelled and assigned, and comments on an open one", async () => {
		const result = await runMain(
			breach,
			{
				openIssues: [
					{
						number: 12,
						title: "[ci-health] H6: 1 fleet job waited more than 30 min",
					},
				],
			},
			[],
			{ CI_HEALTH_ASSIGNEE: "owner-login" },
		);
		assert.equal(result.code, 1);
		const comments = result.calls.filter(
			(call) =>
				call.method === "POST" && call.url.endsWith("/issues/12/comments"),
		);
		assert.equal(comments.length, 1);
		const opened = issuesOpened(result.calls);
		assert.deepEqual(
			opened.map((issue) => issue.title.split(":")[0]),
			["[ci-health] H1", "[ci-health] H2", "[ci-health] H3", "[ci-health] H8"],
		);
		for (const issue of opened) {
			assert.deepEqual(issue.labels, ["ci-health"]);
			assert.deepEqual(issue.assignees, ["owner-login"]);
		}
		assert.equal(
			result.calls.some((call) => call.method === "PATCH"),
			false,
		);
	});

	it("raises H11 when the relay serves a commit behind a change to its sources, and only then", async () => {
		const served = "fb885802b7".padEnd(40, "0");
		const stale = await runMain(clear, {
			relay: {
				served,
				aheadBy: 12,
				files: [
					"docs/ci/health-monitor.md",
					"packages/internal/core/kernel/src/index.ts",
				],
			},
		});
		assert.equal(stale.code, 1);
		assert.equal(stale.report.signals.H11.state, "breach");
		assert.deepEqual(stale.report.signals.H11.evidence, [
			"packages/internal/core/kernel/src/index.ts",
		]);
		assert.deepEqual(
			issuesOpened(stale.calls).map((issue) => issue.title.split(":")[0]),
			["[ci-health] H11"],
		);
		const current = await runMain(clear, {
			relay: { served, aheadBy: 2, files: ["docs/ci/health-monitor.md"] },
		});
		assert.equal(current.code, 0);
		assert.equal(current.report.signals.H11.state, "clear");
	});

	it("opens the issue unassigned when GitHub refuses the assignee", async () => {
		const result = await runMain(breach, { refuseAssignees: true }, [], {
			CI_HEALTH_ASSIGNEE: "an-organization",
		});
		assert.equal(result.code, 1);
		assert.match(result.log, /H1: opened #77/);
	});

	it("--dry-run prints the report and writes nothing to issues", async () => {
		const result = await runMain(breach, {}, ["--dry-run"]);
		assert.equal(result.code, 0);
		assert.equal(result.report.dryRun, true);
		assert.equal(result.report.outcome, "breach");
		assert.equal(
			result.calls.some((call) => call.method !== "GET"),
			false,
		);
		assert.equal(
			result.calls.some((call) => call.url.includes("/issues")),
			false,
		);
		assert.match(result.log, /\| H1 routing did not run \| breach \|/);
	});

	it("a rate-limit answer fails the run without opening an issue, and the window does not move", async () => {
		const result = await runMain(breach, {
			previous: zipped('{"windowEnd":"2026-11-12T10:30:00.000Z"}'),
			rateLimitAt: /\/jobs/,
		});
		assert.equal(result.code, 2);
		assert.equal(result.report.outcome, "failed");
		assert.match(result.report.failure, /rate limit/);
		assert.equal(result.report.windowEnd, "2026-11-12T10:30:00.000Z");
		const jobRequests = result.calls.filter((call) =>
			call.url.includes("/jobs?"),
		);
		assert.equal(
			jobRequests.length,
			new Set(jobRequests.map((call) => call.url)).size,
		);
		assert.equal(
			result.calls.some((call) => call.method === "POST"),
			false,
		);
	});

	it("reads the full window when a jobs endpoint returns one HTTP 502", async () => {
		const result = await runMain(
			breach,
			{ oneBadGatewayAt: /\/runs\/201\/jobs/ },
			["--dry-run"],
		);
		assert.equal(result.code, 0);
		assert.equal(result.report.outcome, "breach");
		assert.equal(result.report.windowEnd, new Date(breach.now).toISOString());
		assert.equal(result.report.requests, result.calls.length);
		assert.equal(
			result.calls.filter((call) => call.url.includes("/runs/201/jobs")).length,
			2,
		);
	});

	it("retries a failed GET only once and does not retry a failed POST", async () => {
		const http = createHttp({
			token: "",
			apiUrl: "https://api.github.com",
			fetch: async () => json({}, 502),
		});
		await assert.rejects(http.github("/runs"), /GitHub answered 502/);
		assert.equal(http.requests(), 2);
		await assert.rejects(
			http.github("/issues", { method: "POST", body: "{}" }),
			/GitHub answered 502/,
		);
		assert.equal(http.requests(), 3);
	});

	it("stops retrying after five retries or at the request budget", async () => {
		const options = {
			token: "",
			apiUrl: "https://api.github.com",
			fetch: async (url: string | URL | Request) =>
				json({}, String(url).endsWith("/transient") ? 503 : 200),
		};
		const http = createHttp(options);
		for (let retry = 0; retry < 5; retry++)
			await assert.rejects(http.github("/transient"), /GitHub answered 503/);
		assert.equal(http.requests(), 10);
		await assert.rejects(http.github("/transient"), /GitHub answered 503/);
		assert.equal(http.requests(), 11);

		const capped = createHttp(options);
		for (let request = 1; request < REQUEST_BUDGET; request++)
			await capped.github("/runs");
		await assert.rejects(capped.github("/transient"), /GitHub answered 503/);
		assert.equal(capped.requests(), REQUEST_BUDGET);
	});

	it(`B7: a legacy-heavy window takes at most ${REQUEST_BUDGET} requests, issues included`, async () => {
		const result = await runMain(largestWindow(MAX_RUNS), {
			previous: zipped('{"windowEnd":"2026-11-12T10:00:00.000Z"}'),
		});
		const total = result.calls.length;
		assert.ok(total + 11 <= REQUEST_BUDGET, `${total} requests`);
		assert.ok(result.report.runs > 100 && result.report.runs < MAX_RUNS);
		assert.equal(result.report.requests, total);
		assert.equal(result.report.truncated, true);
		assert.equal(result.report.signals.H8.state, "unknown");
	});

	it("reads a 477-run window including legacy routes beyond the first API page", async () => {
		const fixture = largestWindow(477, 0);
		const result = await runMain({
			...fixture,
			jobs: { "5476": clear.jobs["101"] ?? [] },
			annotations: clear.annotations,
		});
		assert.equal(result.report.runs, 477);
		assert.equal(result.report.truncated, false);
		assert.equal(result.report.signals.H8.state, "clear");
		assert.ok(
			result.calls.some((call) =>
				call.url.includes("/check-runs/1011/annotations"),
			),
		);
		assert.ok(
			result.calls.some((call) =>
				call.url.includes("/check-runs/1012/annotations"),
			),
		);
	});

	it("reports truncated when the run page limit is exceeded", async () => {
		const result = await runMain(largestWindow(MAX_RUNS + 1, 0));
		assert.equal(result.report.truncated, true);
		assert.equal(result.report.runs, MAX_RUNS);
		assert.equal(result.report.signals.H8.state, "unknown");
		assert.match(result.report.signals.H8.summary, /unsampled runs/);
	});

	it("counts hosted minutes on later job pages and marks incomplete job lists", async () => {
		const jobs = Array.from({ length: 301 }, (_, index) => ({ id: index + 1 }));
		const hosted = {
			id: 101,
			name: "Scripts tests",
			labels: ["ubuntu-latest"],
			runner_name: "GitHub Actions 100000871",
			started_at: "2026-11-12T10:05:00Z",
			completed_at: "2026-11-12T10:06:00Z",
		};
		jobs[100] = hosted;
		const completed = await runMain({
			...clear,
			jobs: { "101": jobs.slice(0, 101) },
		});
		assert.equal(completed.report.paidMinutes.total, 1);
		assert.equal(completed.report.truncated, false);
		const incomplete = await runMain({ ...clear, jobs: { "101": jobs } });
		assert.equal(incomplete.report.paidMinutes.total, 1);
		assert.equal(incomplete.report.truncated, true);
		assert.equal(incomplete.report.signals.H8.state, "unknown");
	});
});

describe("ci-health workflow", () => {
	const root = join(import.meta.dirname, "..", "..");
	const read = (path: string): string => readFileSync(join(root, path), "utf8");

	it("the monitor imports nothing but node builtins", () => {
		const imports = [
			...read("scripts/ci/ci-health.mts").matchAll(
				/^import .* from "([^"]+)";$/gm,
			),
		].map((match) => match[1] ?? "");
		assert.ok(imports.length > 0);
		for (const specifier of imports)
			assert.match(specifier, /^node:/, specifier);
	});

	it("runs every two hours and on dispatch, checks out only the monitor and uploads every report", () => {
		const workflow = read(".github/workflows/ci-health.yml");
		assert.match(workflow, /cron: "\d+ \*\/2 \* \* \*"/);
		assert.match(workflow, /workflow_dispatch:\n {4}inputs:\n {6}dry-run:/);
		for (const permission of ["actions: read", "checks: read", "issues: write"])
			assert.match(workflow, new RegExp(`^  ${permission}$`, "m"));
		assert.doesNotMatch(workflow, /id-token/);
		assert.match(
			workflow,
			/sparse-checkout: \|\n {12}scripts\/ci\/ci-health\.mts\n {12}\.hobo\/ci\.json\n {12}\.hobo\/hobo\.json\n {12}scripts\/ci\/relay-inputs\.mts\n {12}scripts\/lib\/pnpm-lockfile\.mts\n {12}pnpm-lock\.yaml\n/,
		);
		assert.match(workflow, /run: node scripts\/ci\/ci-health\.mts$/m);
		assert.match(
			workflow,
			/run: node scripts\/ci\/relay-inputs\.mts pnpm-lock\.yaml relay-inputs\.json$/m,
		);
		assert.match(
			workflow,
			/if: always\(\)\n {8}uses: actions\/upload-artifact@[0-9a-f]{40}\n {8}with:\n {10}name: \$\{\{ inputs\.dry-run && 'ci-health-dry-run' \|\| 'ci-health-report' \}\}\n {10}path: ci-health-report\.json/,
		);
		for (const setting of [
			"CI_HEALTH_ASSIGNEE",
			"CI_HEALTH_PAID_MINUTES_PER_WINDOW",
			"CI_HEALTH_STALL_MINUTES",
		])
			assert.match(workflow, new RegExp(`^  ${setting}: `, "m"));
	});
});
