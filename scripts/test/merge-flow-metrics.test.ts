import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Http, JsonValue } from "../ci/ci-health.mts";
import {
	buildStacks,
	computeMetrics,
	decodeRecorded,
	distribution,
	evaluate,
	exportThresholds,
	landingTimes,
	type MergeFlowReport,
	type OpenPull,
	parseOpen,
	parseRemovals,
	parseRunRecords,
	type Recorded,
	removalReason,
	renderReport,
	syncIssues,
	THRESHOLDS_CUE,
	type Thresholds,
} from "../ci/merge-flow-metrics.mts";

type OpenIssue = Readonly<{ number: number; title: string }>;
type GithubCall = Readonly<{ method: string; path: string; body: string }>;
type FakeGithub = Readonly<{ http: Http; calls: GithubCall[] }>;

const root = join(import.meta.dirname, "..", "..");
const cue = process.env.HOBO_CUE_BIN || "cue";

const thresholds: Thresholds = {
	windowHours: 24,
	minIntervalMinutes: 20,
	slowGapMinutes: 30,
	maxLandingGapMinutes: 60,
	maxStackLayers: 20,
	maxStackAgeHours: 6,
	maxQueueDwellP90Minutes: 60,
	maxRequests: 600,
};

const recorded = decodeRecorded(
	readFileSync(
		join(import.meta.dirname, "fixtures/merge-flow/2026-12-17-hobo.json.gz"),
	),
);

const end = "2026-12-17T12:00:00Z";
const minutesBefore = (minutes: number): string =>
	new Date(Date.parse(end) - minutes * 60_000).toISOString();

const empty: Recorded = {
	repository: "o/r",
	windowStart: minutesBefore(24 * 60),
	windowEnd: end,
	landed: [],
	open: [],
	removals: [],
	runs: [],
	truncated: false,
};

const pull = (
	number: number,
	base: string,
	head: string,
	ageMinutes: number,
	draft = false,
): OpenPull => ({
	number,
	base,
	head,
	draft,
	createdAt: minutesBefore(ageMinutes),
});

describe("merge flow from the recorded 2026-12-17 window", () => {
	const report = evaluate(recorded, {
		thresholds,
		generatedAt: recorded.windowEnd,
		requests: 0,
		dryRun: true,
	});
	const metrics = report.metrics;

	it("measures landings, gaps, lead and queue time", () => {
		assert.ok(metrics);
		assert.equal(metrics.landings, 111);
		assert.equal(metrics.gaps.slowCount, 16);
		assert.equal(metrics.gaps.slowTotalMinutes, 610.3);
		assert.deepEqual(metrics.queueTime, {
			count: 106,
			medianMinutes: 6.5,
			p90Minutes: 12,
		});
		assert.equal(metrics.leadTime.medianMinutes, 2496.3);
		assert.deepEqual(metrics.removals, {
			merged: 106,
			folded: 123,
			evicted: 13,
			dequeued: 2,
		});
		assert.equal(metrics.ci.stackLayerRuns, 30);
	});

	it("finds the 305-layer stack and raises M1 only", () => {
		assert.equal(metrics?.stacks.deepest?.bottom, 4350);
		assert.equal(metrics?.stacks.deepest?.layers, 305);
		assert.equal(report.signals.M1.state, "breach");
		assert.equal(report.signals.M2.state, "clear");
		assert.equal(report.signals.M3.state, "clear");
		assert.equal(report.outcome, "breach");
		assert.match(renderReport(report), /\| M1 stack not draining \| breach \|/);
	});
});

describe("merge flow core", () => {
	it("takes nearest-rank percentiles", () => {
		assert.deepEqual(distribution([5, 1, 3, 2, 4]), {
			count: 5,
			medianMinutes: 3,
			p90Minutes: 5,
		});
		assert.deepEqual(distribution([]), {
			count: 0,
			medianMinutes: null,
			p90Minutes: null,
		});
	});

	it("chains stacks through head and base refs and ignores drafts for age", () => {
		const stacks = buildStacks(
			[
				pull(1, "main", "a", 30),
				pull(2, "a", "b", 600, true),
				pull(3, "b", "c", 20),
				pull(4, "b", "d", 10),
				pull(5, "main", "e", 5),
				pull(6, "gone", "f", 400),
			],
			end,
		);
		assert.deepEqual(
			stacks.map((stack) => [stack.bottom, stack.layers, stack.pulls]),
			[
				[1, 3, 4],
				[5, 1, 1],
				[6, 1, 1],
			],
		);
		assert.equal(stacks[0]?.oldestLayer, 1);
		assert.equal(stacks[0]?.oldestLayerAgeHours, 0.5);
	});

	it("survives a head/base cycle", () => {
		const stacks = buildStacks(
			[pull(1, "y", "x", 1), pull(2, "x", "y", 1)],
			end,
		);
		assert.deepEqual(stacks, []);
	});

	it("classifies queue removals", () => {
		const landed = new Set([1]);
		const at = minutesBefore(10);
		assert.equal(
			removalReason({ number: 1, at, byBot: true, mergedAt: at }, landed),
			"merged",
		);
		assert.equal(
			removalReason({ number: 2, at, byBot: true, mergedAt: at }, landed),
			"folded",
		);
		assert.equal(
			removalReason(
				{ number: 1, at, byBot: true, mergedAt: minutesBefore(0) },
				landed,
			),
			"evicted",
		);
		assert.equal(
			removalReason({ number: 3, at, byBot: false, mergedAt: null }, landed),
			"dequeued",
		);
	});

	it("raises M2 when nothing lands while an older ready PR targets main", () => {
		const stalled: Recorded = {
			...empty,
			landed: [
				{
					number: 9,
					createdAt: minutesBefore(300),
					mergedAt: minutesBefore(90),
					readyAt: null,
					queuedAt: null,
				},
			],
			open: [pull(10, "main", "h", 120), pull(11, "main", "i", 5)],
		};
		const metrics = computeMetrics(stalled, thresholds);
		assert.deepEqual(metrics.waitingOnMain, [10]);
		const report = evaluate(stalled, {
			thresholds,
			generatedAt: end,
			requests: 0,
			dryRun: true,
		});
		assert.equal(report.signals.M2.state, "breach");
		assert.equal(report.signals.M3.state, "unknown");
		const quiet = evaluate(
			{ ...stalled, open: [pull(11, "main", "i", 5)] },
			{ thresholds, generatedAt: end, requests: 0, dryRun: true },
		);
		assert.equal(quiet.signals.M2.state, "clear");
	});

	it("raises M3 on a slow queue p90", () => {
		const slow: Recorded = {
			...empty,
			landed: [
				{
					number: 1,
					createdAt: minutesBefore(200),
					readyAt: null,
					queuedAt: minutesBefore(100),
					mergedAt: minutesBefore(5),
				},
			],
		};
		const report = evaluate(slow, {
			thresholds,
			generatedAt: end,
			requests: 0,
			dryRun: true,
		});
		assert.equal(report.signals.M3.state, "breach");
		assert.equal(report.metrics?.queueTime.p90Minutes, 95);
	});
});

describe("merge flow adapter parsing", () => {
	it("reads ready and last queue entry before the merge", () => {
		const mergedAt = "2026-12-17T10:00:00Z";
		assert.deepEqual(
			landingTimes(
				[
					{ event: "ready_for_review", created_at: "2026-12-17T08:00:00Z" },
					{ event: "ready_for_review", created_at: "2026-12-17T08:30:00Z" },
					{ event: "added_to_merge_queue", created_at: "2026-12-17T09:00:00Z" },
					{ event: "added_to_merge_queue", created_at: "2026-12-17T09:40:00Z" },
					{ event: "added_to_merge_queue", created_at: "2026-12-17T11:00:00Z" },
				],
				mergedAt,
			),
			{ readyAt: "2026-12-17T08:00:00Z", queuedAt: "2026-12-17T09:40:00Z" },
		);
	});

	it("keeps fork heads out of same-repository stacks", () => {
		const page: JsonValue = [
			{
				number: 7,
				draft: true,
				created_at: end,
				base: { ref: "main" },
				head: { ref: "feature", repo: { full_name: "O/R" } },
			},
			{
				number: 8,
				created_at: end,
				base: { ref: "feature" },
				head: { ref: "next", repo: { full_name: "fork/r" } },
			},
		];
		assert.deepEqual(
			parseOpen(page, "o/r").map((entry) => [entry.head, entry.draft]),
			[
				["feature", true],
				["8:next", false],
			],
		);
	});

	it("reads queue removals and run bases", () => {
		assert.deepEqual(
			parseRemovals(
				[
					{
						event: "removed_from_merge_queue",
						created_at: minutesBefore(1),
						actor: { type: "Bot" },
						issue: { number: 4, pull_request: { merged_at: null } },
					},
					{
						event: "merged",
						created_at: minutesBefore(1),
						issue: { number: 5 },
					},
				],
				empty.windowStart,
				end,
			),
			[{ number: 4, at: minutesBefore(1), byBot: true, mergedAt: null }],
		);
		assert.deepEqual(
			parseRunRecords({
				workflow_runs: [
					{
						event: "pull_request",
						conclusion: null,
						status: "queued",
						pull_requests: [{ base: { ref: "a" } }],
					},
				],
			}),
			[{ event: "pull_request", conclusion: "queued", baseRefs: ["a"] }],
		);
	});
});

describe("merge flow issues", () => {
	const breach = evaluate(recorded, {
		thresholds,
		generatedAt: recorded.windowEnd,
		requests: 0,
		dryRun: false,
	});
	const fakeHttp = (open: readonly OpenIssue[]): FakeGithub => {
		const calls: GithubCall[] = [];
		const http: Http = {
			token: "",
			requests: () => calls.length,
			raw: () => Promise.reject(new Error("no raw reads")),
			github(path, request) {
				calls.push({
					method: request?.method ?? "GET",
					path,
					body: request?.body ?? "",
				});
				if (!request) return Promise.resolve(open);
				return Promise.resolve({ number: 99 });
			},
		};
		return { http, calls };
	};

	it("opens a breach issue and closes a cleared one", async () => {
		const { http, calls } = fakeHttp([
			{ number: 41, title: "[ci-health] M2: nothing landed" },
		]);
		const done = await syncIssues(http, "o/r", breach, {
			assignee: "",
			runUrl: "",
		});
		assert.deepEqual(done, ["M1: opened #99", "M2: closed #41"]);
		const created = JSON.parse(calls[1]?.body ?? "{}");
		assert.match(
			created.title,
			/^\[ci-health\] M1: open stack #4350 is 305 layers deep/,
		);
		assert.deepEqual(created.labels, ["ci-health"]);
		assert.deepEqual(
			calls.slice(2).map((call) => `${call.method} ${call.path}`),
			["POST /repos/o/r/issues/41/comments", "PATCH /repos/o/r/issues/41"],
		);
	});

	it("updates an open breach issue in place", async () => {
		const { http, calls } = fakeHttp([
			{ number: 40, title: "[ci-health] M1: old summary" },
		]);
		const report: MergeFlowReport = breach;
		assert.deepEqual(
			await syncIssues(http, "o/r", report, { assignee: "", runUrl: "" }),
			["M1: updated #40"],
		);
		assert.equal(calls[1]?.method, "PATCH");
	});
});

describe("merge flow thresholds come from CUE", () => {
	it("exports the committed thresholds", () => {
		assert.deepEqual(exportThresholds(cue), thresholds);
	});

	it("refuses thresholds the schema forbids", () => {
		const dir = mkdtempSync(join(tmpdir(), "merge-flow-"));
		try {
			const file = join(dir, "merge_flow.cue");
			writeFileSync(
				file,
				readFileSync(THRESHOLDS_CUE, "utf8").replace(
					/maxLandingGapMinutes:\s+60/,
					"maxLandingGapMinutes: 10",
				),
			);
			assert.throws(() => exportThresholds(cue, file));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("merge flow workflow", () => {
	const read = (path: string): string => readFileSync(join(root, path), "utf8");

	it("imports only node builtins and the monitor", () => {
		const imports = [
			...read("scripts/ci/merge-flow-metrics.mts").matchAll(
				/^import [^;]*? from "([^"]+)";$/gms,
			),
		].map((match) => match[1] ?? "");
		assert.ok(imports.length > 0);
		for (const specifier of imports)
			assert.match(specifier, /^(node:|\.\/ci-health\.mts$)/, specifier);
	});

	it("runs after merge-group Fabric runs, on schedule and on dispatch", () => {
		const workflow = read(".github/workflows/ci-health.yml");
		assert.match(
			workflow,
			/workflow_run:\n {4}workflows: \["HoBo CI Fabric"\]\n {4}types: \[completed\]/,
		);
		assert.match(
			workflow,
			/github\.event_name == 'workflow_run' && github\.event\.workflow_run\.event == 'merge_group'/,
		);
		assert.match(
			workflow,
			/sparse-checkout: \|\n {12}scripts\/ci\/merge-flow-metrics\.mts\n {12}scripts\/ci\/ci-health\.mts\n {12}scripts\/ci\/data-models\/merge_flow\.cue\n/,
		);
		assert.match(workflow, /run: node scripts\/ci\/merge-flow-metrics\.mts$/m);
		assert.match(
			workflow,
			/name: \$\{\{ inputs\.dry-run && 'merge-flow-dry-run' \|\| 'merge-flow-report' \}\}\n {10}path: merge-flow-report\.json/,
		);
	});
});
