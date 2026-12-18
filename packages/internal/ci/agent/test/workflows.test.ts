import { expect, it } from "vitest";
import {
	compareJobHistory,
	inspectWorkflow,
	type JobSample,
} from "../src/workflows.js";

it("ranks workflow risks and treats shell steps and reusable jobs as data", () => {
	const source = `on: pull_request_target
permissions: write-all
jobs:
  check:
    strategy:
      matrix:
        node: [22,22]
    steps:
      - uses: actions/checkout@main
      - run: pnpm install
  call:
    uses: acme/workflows/.github/workflows/lint.yaml@main
`;
	const result = inspectWorkflow(source);
	if (result.status !== "analyzed") throw new Error("expected recommendations");
	expect(
		result.recommendations
			.filter((r) => r.job === "check")
			.map((r) => r.problem),
	).toEqual([
		"privileged-trigger",
		"broad-permissions",
		"mutable-reference",
		"missing-timeout",
		"duplicate-matrix",
		"uncached-install",
		"missing-concurrency",
	]);
	expect(
		result.recommendations
			.filter((r) => r.job === "call")
			.map((r) => r.problem),
	).toEqual([
		"privileged-trigger",
		"broad-permissions",
		"mutable-reference",
		"missing-concurrency",
	]);
});
it("accepts a constrained workflow and declines invalid or oversized documents", () => {
	expect(
		inspectWorkflow(`on: pull_request
permissions: {contents: read}
concurrency: group
jobs:
  check:
    timeout-minutes: 15
    steps:
      - uses: actions/setup-node@${"a".repeat(40)}
        with: { cache: pnpm }
      - run: pnpm install
  call:
    uses: ./.github/workflows/local.yml
`),
	).toEqual({ status: "analyzed", recommendations: [] });
	for (const source of [
		"on: {",
		"on: push\njobs: {a: *missing}",
		"a".repeat(524289),
	])
		expect(inspectWorkflow(source).status).not.toBe("analyzed");
});
const sample: JobSample = {
	runId: 1,
	attempt: 1,
	startedMs: 1,
	route: "linux",
	runner: "self",
	available: true,
	fallback: false,
	cache: "warm",
	conclusion: "success",
	queueMs: 5,
	durationMs: 45,
	costMicros: null,
};
const before = { startMs: 0, endMs: 100, samples: [sample] };
it("compares matched windows, reporting partial data, outliers, retries and runner mix separately", () => {
	const runs: Partial<JobSample>[] = [
		{},
		{ durationMs: 100 },
		{ durationMs: 30 },
		{ conclusion: "infrastructure", available: false },
		{ conclusion: "failure" },
		{ conclusion: "flaky", attempt: 2 },
		{ conclusion: "cancelled", durationMs: 200 },
		{ cache: "cold" },
		{ runner: "hosted", fallback: true },
	];
	const result = compareJobHistory("example/repo", before, {
		startMs: 100,
		endMs: 200,
		samples: runs.map((r, i) => ({
			...sample,
			runId: i + 2,
			startedMs: 101,
			...r,
		})),
	});
	expect(result.cohorts).toMatchObject([
		{
			uncertainty: "small-sample",
			current: {
				samples: 7,
				unavailable: 1,
				retries: 1,
				infrastructure: 1,
				failures: 1,
				flaky: 1,
				cancelled: 1,
				runtime: { count: 3, p50: 45, p95: 100 },
				queue: { count: 6 },
				cost: { count: 0, p50: null },
			},
		},
		{ cache: "cold", uncertainty: "unmatched-runner" },
		{ current: { commercialFallback: 1 } },
	]);
	expect(result.cohorts[0]?.current.links[0]).toBe(
		"https://github.com/example/repo/actions/runs/2/attempts/1",
	);
});
it("does not double count run attempts or compare misfiled samples", () => {
	for (const samples of [[sample], [{ ...sample, runId: 2 }]]) {
		expect(() =>
			compareJobHistory("example/repo", before, {
				startMs: 100,
				endMs: 200,
				samples,
			}),
		).toThrow();
	}
});

it("applies shared timeouts, permissions and aliased steps to each validation job", () => {
	const result = inspectWorkflow(`on: pull_request
concurrency: validation
jobs:
  relay-validate:
    timeout-minutes: &timeout 40
    permissions: &read {contents: read}
    steps: &validation
      - uses: actions/checkout@main
      - env: &environment {CHECK: yes}
        run: pnpm test
      - env: *environment
        run: pnpm lint
  validate:
    timeout-minutes: *timeout
    permissions: *read
    steps: *validation
`);
	expect(result).toEqual({
		status: "analyzed",
		recommendations: [
			{ job: "relay-validate", problem: "mutable-reference" },
			{ job: "validate", problem: "mutable-reference" },
		],
	});
});
it("rejects cycles, ambiguous anchors and oversized expansions before validating workflow fields", () => {
	const graph = Array.from(
		{ length: 66 },
		(_, i) => `n${i + 1}: &s${i + 1} [*s${i}]`,
	).join("\n");
	const entries = "a, ".repeat(4096);
	const large = "🧪".repeat(30000);
	for (const extra of [
		"loop: &loop {self: *loop}",
		"a: &one 1\nb: &one 2",
		`n0: &s0 x\n${graph}`,
		`values: &values [${entries}]\nexpanded: [${"*values, ".repeat(8)}]`,
		`text: &text "${large}"\nexpanded: [${"*text, ".repeat(9)}]`,
		`a: &a x\nb: &b y\nc: &c z\nexpanded: [${"*a, *b, *c, ".repeat(86)}]`,
	]) {
		expect(
			inspectWorkflow(`on: push\njobs: {check: {steps: []}}\n${extra}`).status,
		).toBe("invalid");
	}
});

it("accepts repository-local actions without suppressing mutable or malformed references", () => {
	const sha = "a".repeat(40);
	const safe = [
		"$/.github/actions/ci-runner-preflight",
		"./.github/actions/install-sjq",
		"./.ci-trusted/.github/actions/route-runner",
		`actions/checkout@${sha}`,
		`docker://alpine@sha256:${"b".repeat(64)}`,
	];
	const unsafe = [
		"actions/checkout@main",
		"actions/checkout@v4",
		"docker://alpine:latest",
		"$/external/task",
		"$/.github/actions/..",
		"$/.github/actions/../task",
		"$/.github/actions/task/child",
		"$/.github/actions/task@main",
		"$/.github/actions/%2e%2e",
		"$/.github/actions/task\\other",
		"./../task",
		"./a//b",
		`./../task@${sha}`,
		`owner/repo/../task@${sha}`,
		`$/.github/actions/task@${sha}`,
	];
	const jobs = [...safe, ...unsafe].map(
		(ref, i) => `  job-${i}:
    timeout-minutes: 5
    steps:
      - uses: ${JSON.stringify(ref)}`,
	);
	const result = inspectWorkflow(`on: push
permissions: {contents: read}
concurrency: validation
jobs:
${jobs.join("\n")}`);
	expect(result).toEqual({
		status: "analyzed",
		recommendations: unsafe.map((_, i) => ({
			job: `job-${i + safe.length}`,
			problem: "mutable-reference",
		})),
	});
});
