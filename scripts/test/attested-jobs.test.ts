import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gateRelayIf, relayIf } from "../checks/lint-actions.ts";
import {
	ATTESTATION_EVENTS,
	asObject,
	asText,
	COVERED_JOBS,
	GATE_JOBS,
	parseJson,
	type JsonValue,
} from "../ci/attestation.mts";
import {
	conditionHolds,
	ExpressionError,
	evaluateExpression,
	expressionsOf,
	laneBuckets,
	loadPlan,
	type PlannedJob,
	parsePlan,
	substituteExpressions,
} from "../ci/attested-jobs.mts";
import {
	elevated,
	LANE_DIR,
	loadLanes,
	plan as planLanes,
} from "../ci/ci-lanes.mts";
import { localContext, type StepValues } from "../ci/local-attest.mts";
import { workflowDocument, workflowJob } from "../lib/workflow-job-steps.mts";
import { testRunner } from "./support/test-runner.ts";

const { describe, it } = await testRunner();
const plan = loadPlan();
const lanes = loadLanes();
const JOB_TOKEN = "${{ github.token }}";
const laneScript = (id: string) => readFileSync(`${LANE_DIR}/${id}.sh`, "utf8");
const laneJob = (id: string): PlannedJob => {
	const job = plan.find((entry) => entry.id === id);
	assert.ok(job?.lanes, `${id} runs as lanes`);
	return job;
};

/** The condition that skips a job the route job verified a signed local run for. */
const skipWhenAttested = (job: string) =>
	`!(needs.route.result == 'success' && needs.route.outputs.attested == 'true' && contains(needs.route.outputs.attested-jobs, '"${job}"'))`;
const skipWhenAttestedOnGreenRoute = (job: string) =>
	`!( needs.route.result == 'success' && needs.route.outputs.attested == 'true' && contains(needs.route.outputs.attested-jobs, '"${job}"'))`;

const relayedCondition = (
	jobs: Readonly<Record<string, JsonValue>> | undefined,
	id: string,
): string | undefined =>
	asText(asObject(jobs?.[`relay-${id}`])?.if) ??
	asText(asObject(jobs?.[id])?.if);

describe("the description of the covered jobs", () => {
	it("describes exactly the covered jobs, the gate's first and in order", () => {
		assert.deepEqual(
			plan.map((job) => job.id),
			[...COVERED_JOBS],
		);
		assert.deepEqual(
			plan.slice(0, GATE_JOBS.length).map((job) => job.id),
			[...GATE_JOBS],
		);
	});

	// The drift test: the local runner executes this description, never the
	// workflow, so the two must say the same thing. When this fails, copy the
	// workflow's change into scripts/ci/attested-jobs.json and decide what a
	// local run does with any new step (`local: run`, or `skip` with a reason).
	for (const job of plan)
		it(`${job.id} matches its workflow job step for step`, () => {
			const inWorkflow = workflowJob(
				readFileSync(job.workflow, "utf8"),
				job.workflowJob ?? job.id,
			);
			const {
				id: _id,
				workflow: _workflow,
				workflowJob: _workflowJob,
				lanes: _lanes,
				uncoveredWhen: _when,
				...described
			} = job;
			const tokenFree = Object.fromEntries(
				Object.entries(inWorkflow.env).filter(
					([, value]) => value !== JOB_TOKEN,
				),
			);
			assert.equal(inWorkflow.steps.length, job.steps.length);
			assert.deepEqual(
				{
					...described,
					steps: job.steps.map(
						({ local: _local, reason: _reason, ...step }) => step,
					),
				},
				{
					...inWorkflow,
					env: tokenFree,
					steps: inWorkflow.steps.map((step, index) => {
						const planned = job.steps[index];
						if (
							planned?.local !== "skip" ||
							planned.run !== undefined ||
							!/TOKEN/u.test(step.run ?? "")
						)
							return step;
						const { run: _run, ...rest } = step;
						return rest;
					}),
				},
			);
			assert.ok(
				!JSON.stringify(job).includes(JOB_TOKEN),
				`${job.id} must not carry the job token`,
			);
		});

	it("runs exactly the lanes that name each covered job, in the standard buckets", () => {
		for (const lane of lanes)
			for (const id of lane.jobs ?? []) {
				assert.ok(
					(COVERED_JOBS as readonly string[]).includes(id),
					`${lane.id} names ${id}, which is not a covered job`,
				);
				const job = plan.find((entry) => entry.id === id);
				assert.ok(job, id);
				if (job.lanes) assert.ok(job.lanes.includes(lane.id), lane.id);
			}
		for (const job of plan) {
			if (!job.lanes) continue;
			assert.equal(job.workflowJob, "lanes", job.id);
			assert.deepEqual(
				job.lanes,
				lanes
					.filter((lane) => lane.jobs?.includes(job.id))
					.map((lane) => lane.id),
				job.id,
			);
			for (const id of job.lanes) {
				const lane = lanes.find((entry) => entry.id === id);
				assert.ok(lane && !elevated(lane), `${id} runs in a standard bucket`);
			}
			const run = job.steps.find((step) => step.name === "Run lanes");
			assert.equal(run?.local, "run", job.id);
			assert.match(run?.run ?? "", /scripts\/ci\/ci-lanes\.mts run /u);
			assert.equal(run?.env?.BUCKET_LANES, "${{ matrix.bucket.lanes }}");
		}
	});

	it("runs every command of a covered job, or says why one is not needed here", () => {
		for (const job of plan)
			for (const [index, step] of job.steps.entries()) {
				const at = `${job.id} step ${index + 1}`;
				if (step.local === "skip") {
					assert.ok((step.reason ?? "").length > 20, `${at} needs a reason`);
					continue;
				}
				assert.ok(step.run, `${at} has nothing to run`);
				assert.equal(step.uses, undefined, `${at} cannot run an action`);
			}
	});

	it("only leaves out CI setup, cache, registry login, or image pipeline steps", () => {
		const left = plan.flatMap((job) =>
			job.steps
				.filter(
					(step) =>
						step.local === "skip" &&
						(step.run !== undefined || step.uses === undefined),
				)
				.map((step) => `${job.id}: ${step.name}`),
		);
		const bucketSkips = (id: string) => [
			`${id}: Log in to GHCR for image lanes`,
			`${id}: Prune Turbo cache`,
		];
		assert.deepEqual(left, [
			...bucketSkips("pr_gate_validation"),
			...bucketSkips("workspace_tests"),
			...bucketSkips("pr_affected"),
			...bucketSkips("scripts-tests"),
			...bucketSkips("pr-offpath"),
			...bucketSkips("artifact-trust"),
			...bucketSkips("ci-guard"),
			...bucketSkips("secret-scan"),
			"release-contract: Ensure worker toolchain image",
			"release-contract: Build affected images + live OCI config contract",
			"release-contract: Clean up OCI build artifacts",
			"release-contract: Prune Turbo cache",
		]);
	});

	it("keeps PR plugin validation credential-free and non-publishing", () => {
		const gate = laneJob("pr_gate_validation");
		assert.deepEqual(gate.lanes, ["pr-gate-validation"]);
		assert.equal(
			gate.env.PR_HEAD_SHA,
			"${{ github.event.pull_request.head.sha }}",
		);
		assert.ok(!Object.values(gate.env).includes(JOB_TOKEN));
		const script = laneScript("pr-gate-validation");
		const plugin = script
			.split("\n")
			.filter((line) => /agent-plugin:(build|check)/u.test(line));
		assert.equal(plugin.length, 2);
		for (const line of plugin)
			assert.match(
				line,
				/^env -u GH_TOKEN -u GITHUB_TOKEN -u GHCR_TOKEN GITHUB_HEAD_SHA="\$\{PR_HEAD_SHA:-\}" pnpm run agent-plugin:(build|check)$/u,
			);
		assert.doesNotMatch(
			script,
			/GITHUB_ENV|GITHUB_OUTPUT|--verify-attestation/u,
		);
		const document = workflowDocument(readFileSync(gate.workflow, "utf8"));
		const jobs = asObject(document.jobs);
		const job = asObject(jobs?.[gate.workflowJob ?? gate.id]);
		const permissions = Object.values(asObject(job?.permissions) ?? {});
		assert.ok(permissions.length > 0);
		for (const level of permissions) assert.equal(level, "read");
		assert.doesNotMatch(
			relayedCondition(jobs, gate.workflowJob ?? gate.id) ?? "",
			/agent-plugin-provenance/u,
		);
		assert.doesNotMatch(
			gate.steps.map((step) => step.run ?? "").join("\n"),
			/GH_TOKEN=.*GITHUB_ENV/u,
		);
		const provenance = asObject(jobs?.["agent-plugin-provenance"]);
		assert.match(
			relayedCondition(jobs, "agent-plugin-provenance") ?? "",
			/refs\/heads\/main/u,
		);
		assert.deepEqual(asObject(provenance?.permissions), {
			contents: "read",
			"id-token": "write",
			attestations: "write",
		});
	});

	it("builds current sources in every scripts test shard, locally as in CI", () => {
		const scripts = laneJob("scripts-tests");
		assert.equal(
			scripts.matrix,
			"${{ fromJSON(needs.route.outputs.lanes-buckets) }}",
		);
		assert.deepEqual(
			laneBuckets(".", scripts.lanes ?? [], "pull_request").map(
				(bucket) => bucket.lanes,
			),
			[
				"scripts-tests:0/4,scripts-tests:1/4,scripts-tests:2/4,scripts-tests:3/4",
			],
		);
		const script = laneScript("scripts-tests");
		assert.match(script, /scripts\/ci\/scripts-test-imports\.mts/u);
		assert.match(script, /turbo run build\b/u);
		assert.match(
			script,
			/pnpm run test:scripts --shard="\$SHARD\/\$SHARD_TOTAL"/u,
		);
		assert.doesNotMatch(script, /build outputs/u);
	});

	it("leaves no check out of a local run, and runs the gate checks", () => {
		for (const job of plan.filter((entry) => entry.lanes))
			for (const step of job.steps.filter((entry) => entry.local === "skip"))
				assert.doesNotMatch(step.run ?? "", /impact-classifier|ci-lanes/u);
		for (const lane of lanes)
			assert.doesNotMatch(laneScript(lane.id), /impact-classifier\.mts/u);
		const script = laneScript("pr-gate-validation");
		for (const check of [
			/pnpm run lint:code/u,
			/pnpm agent:check -- --base="\$BASE" --external-workspace-tests/u,
			/pnpm run check:all/u,
		])
			assert.match(script, check);
	});

	it("does not cover the release contract once a release image is affected", () => {
		const release = plan.find((job) => job.id === "release-contract");
		assert.deepEqual(release?.uncoveredWhen, {
			step: "affected",
			output: "image_ids",
			reason:
				"a release image is affected, and building it needs the CI image pipeline",
		});
		// Every step left out for that reason is one the workflow itself only
		// runs when an image is affected.
		for (const step of release?.steps ?? [])
			if (step.reason?.includes("release image"))
				assert.match(
					step.if ?? "",
					/steps\.affected\.outputs\.image_ids != ''/,
				);
		assert.ok(
			release?.steps.some(
				(step) => step.id === "affected" && step.local === "run",
			),
		);
	});

	it("rejects a description that is not the shape the runner expects", () => {
		const job = {
			id: "ci-guard",
			workflow: ".github/workflows/hobo-ci.yml",
			workflowEnv: {},
			env: {},
			outputs: {},
			steps: [{ run: "true", local: "run" }],
		};
		assert.equal(parsePlan(JSON.stringify({ jobs: [job] })).length, 1);
		for (const broken of [
			{ ...job, id: "ci-runner-image" },
			{ ...job, steps: [{ run: "true" }] },
			{ ...job, steps: [{ run: "true", local: "maybe" }] },
			{ ...job, steps: [{ uses: "./x", local: "run" }] },
			{ ...job, steps: [{ run: "true", local: "skip" }] },
			{ ...job, env: { A: 1 } },
		])
			assert.throws(
				() => parsePlan(JSON.stringify({ jobs: [broken] })),
				JSON.stringify(broken),
			);
		assert.throws(() => parsePlan(JSON.stringify({ jobs: [job, job] })));
		assert.throws(() => parsePlan("{}"));
	});
});

describe("skipping a covered job in the workflows", () => {
	const workflows = [...new Set(plan.map((job) => job.workflow))];

	it("skips each covered job on its own id, and no other job", () => {
		for (const path of workflows) {
			const document = asObject(
				workflowDocument(readFileSync(path, "utf8")).jobs,
			);
			const jobs = Object.entries(document ?? {});
			assert.ok(jobs.length > 0, path);
			for (const [id, job] of jobs) {
				const condition = asText(asObject(job)?.if) ?? "";
				const relay = asObject(document?.[`relay-${id}`]);
				if (relay !== undefined) {
					const gate = /\balways\(\)/u.test(asText(relay.if) ?? "");
					assert.equal(
						condition,
						gate ? gateRelayIf(`relay-${id}`) : relayIf(`relay-${id}`),
						`${path}: ${id} must run on its relay's outcome`,
					);
					continue;
				}
				const subject = id.startsWith("relay-")
					? id.slice("relay-".length)
					: id;
				const covered = plan.some(
					(planned) => planned.id === subject && planned.workflow === path,
				);
				if (!covered) {
					assert.doesNotMatch(
						condition,
						/attested/u,
						`${path}: ${id} is not a covered job and must not be skipped for an attestation`,
					);
					continue;
				}
				const skipPattern =
					subject === "release-contract" && path.endsWith("release-hobo.yml")
						? skipWhenAttestedOnGreenRoute(subject)
						: skipWhenAttested(subject);
				assert.ok(
					condition.includes(skipPattern),
					`${path}: ${id} must be skipped when attested, by its own id`,
				);
				assert.equal(
					condition.split("attested-jobs").length - 1,
					1,
					`${path}: ${id} must name only itself`,
				);
			}
		}
	});

	it("checks for an attestation in the route job of each workflow with a covered job", () => {
		for (const path of workflows) {
			const text = readFileSync(path, "utf8");
			const route =
				text.match(/\n  route:\n[\s\S]*?(?=\n  [A-Za-z0-9_-]+:\n|$)/u)?.[0] ??
				"";
			for (const needed of [
				"scripts/ci/attestation.mts",
				"scripts/ci/verify-attestation.mts",
				"attested: ${{ steps.route.outputs.attested }}",
				"attested-jobs: ${{ steps.route.outputs.attested-jobs }}",
			])
				assert.ok(route.includes(needed), `${path}: route job lacks ${needed}`);
		}
	});

	it("plans each covered lane unless a verified run names its job, and gates on the route", () => {
		for (const job of plan.filter((entry) => entry.lanes))
			for (const event of ATTESTATION_EVENTS) {
				const planned = (attestedJobs: readonly string[]) =>
					planLanes({
						lanes,
						event,
						changed: null,
						attestedJobs,
						scope: () => ({ needed: true, reason: "" }),
						targetSeconds: 600,
						maxBuckets: 3,
						cpus: 4,
					}).planned.map((run) => run.split(":")[0]);
				for (const id of job.lanes ?? []) {
					const lane = lanes.find((entry) => entry.id === id);
					assert.ok(lane);
					assert.equal(
						planned([]).includes(id),
						lane.events.includes(event),
						`${id} on ${event}`,
					);
					assert.equal(
						planned([job.id]).includes(id),
						false,
						`${id} is dropped for an attested ${job.id}`,
					);
				}
			}
		const gate = asObject(
			asObject(
				workflowDocument(readFileSync(".github/workflows/hobo-ci.yml", "utf8"))
					.jobs,
			)?.["pr-gate"],
		);
		assert.match(
			JSON.stringify(gate?.steps),
			/\[ \\"\$ROUTE_RESULT\\" = \\"success\\" \]/u,
		);
	});

	it("tracks every release job the route job can skip for an attestation", () => {
		const text = readFileSync(".github/workflows/release-hobo.yml", "utf8");
		const skippable = Object.entries(workflowDocument(text).jobs ?? {}).filter(
			([, job]) => {
				const condition = asText(asObject(job)?.if) ?? "";
				return (
					condition.includes("needs.route.result") &&
					condition.includes("attested-jobs")
				);
			},
		);
		assert.deepEqual(
			skippable.map(([id]) => id),
			["relay-release-contract"],
			"only release-contract is attestation-skippable; release-main-train-gate, release-realize and release-hobo-integration gate on needs.route.result but resolve a version or prove things in CI that no local attestation can stand in for",
		);
		const normalize = (condition: string) =>
			condition.replaceAll(/\s+/gu, " ").trim();
		for (const [relay, job] of skippable) {
			const id = relay.slice("relay-".length);
			const planned = plan.find((entry) => entry.id === id);
			if (!planned) continue;
			assert.equal(
				normalize(planned.if ?? ""),
				normalize(asText(asObject(job)?.if) ?? ""),
				`${id}: the plan's condition drifted from the workflow's`,
			);
		}
	});
});

describe("expressions in the description", () => {
	const context = (
		event: (typeof ATTESTATION_EVENTS)[number],
		values: StepValues = {},
		job?: PlannedJob,
	) => {
		const buckets = job?.lanes ? laneBuckets(".", job.lanes, event) : [];
		return localContext({
			event,
			target: {
				mergeCommit: "c".repeat(40),
				base: "b".repeat(40),
				head: "d".repeat(40),
				baseBranch: "main",
			},
			steps: new Map([["scope", values]]),
			env: values,
			shard: {
				index: 2,
				total: 4,
				value: buckets[0] ? parseJson(JSON.stringify(buckets[0])) : 5,
			},
			jobResults: new Map(plan.map((entry) => [entry.id, "success" as const])),
			jobOutputs: new Map([["pr_gate_validation", values]]),
			buckets,
		});
	};

	it("can all be given a value on a developer's machine, for both events", () => {
		for (const event of ATTESTATION_EVENTS)
			for (const job of plan)
				for (const expression of expressionsOf(job))
					assert.doesNotThrow(
						() => evaluateExpression(expression, context(event, {}, job)),
						`${job.id}: ${expression}`,
					);
	});

	it("runs each covered job on the events its lanes name", () => {
		const runsOn = (id: string, event: (typeof ATTESTATION_EVENTS)[number]) => {
			const job = plan.find((entry) => entry.id === id);
			return conditionHolds(job?.if, context(event, {}, job));
		};
		for (const id of [
			"pr_gate_validation",
			"workspace_tests",
			"scripts-tests",
			"release-contract",
		]) {
			assert.equal(runsOn(id, "pull_request"), true, id);
			assert.equal(runsOn(id, "merge_group"), true, id);
		}
		for (const id of [
			"pr_affected",
			"pr-offpath",
			"artifact-trust",
			"ci-guard",
			"secret-scan",
		]) {
			assert.equal(runsOn(id, "pull_request"), true, id);
			assert.equal(runsOn(id, "merge_group"), false, id);
		}
	});

	it("gives a covered job's bucket the lanes it runs", () => {
		const job = laneJob("ci-guard");
		const pr = context("pull_request", {}, job);
		assert.equal(evaluateExpression("matrix.bucket.lanes", pr), "ci-guard");
		assert.equal(evaluateExpression("matrix.bucket.install", pr), true);
		assert.equal(
			evaluateExpression("needs.route.outputs.ci-base", pr),
			"b".repeat(40),
		);
		assert.equal(
			evaluateExpression(
				"needs.route.outputs.lanes-any",
				context("merge_group", {}, job),
			),
			"false",
		);
	});

	it("gives the base, the event and the shard their local values", () => {
		const pr = context("pull_request");
		const group = context("merge_group");
		assert.equal(
			evaluateExpression("github.event.pull_request.base.sha", pr),
			"b".repeat(40),
		);
		assert.equal(
			evaluateExpression("github.event.pull_request.base.sha", group),
			"",
		);
		assert.equal(
			evaluateExpression("github.event.merge_group.base_sha", group),
			"b".repeat(40),
		);
		assert.equal(
			evaluateExpression("github.event.merge_group.base_sha", pr),
			"",
		);
		assert.equal(evaluateExpression("runner.environment", pr), "github-hosted");
		assert.notEqual(
			evaluateExpression("runner.environment", pr),
			"self-hosted",
		);
		assert.equal(
			substituteExpressions("origin/${{ github.base_ref }}", pr),
			"origin/main",
		);
		assert.equal(
			substituteExpressions("${{ github.sha }}", pr),
			"c".repeat(40),
		);
		assert.equal(
			substituteExpressions(
				"${{ strategy.job-index }}/${{ strategy.job-total }}",
				pr,
			),
			"2/4",
		);
		assert.equal(
			evaluateExpression("vars.HOBO_IMPACT_GATE || 'shadow'", pr),
			"shadow",
		);
		assert.equal(
			substituteExpressions(
				"${{ needs.pr_gate_validation.outputs.pr_base }}",
				context("pull_request", { pr_base: "abc" }),
			),
			"abc",
		);
	});

	it("never has an attestation of its own to skip a job for", () => {
		// The remote required gate checks its actual route; the local run only
		// reproduces the dependent job after that prerequisite succeeds.
		assert.equal(
			evaluateExpression("needs.route.result", context("pull_request")),
			"success",
		);
		for (const job of COVERED_JOBS)
			assert.equal(
				evaluateExpression(skipWhenAttested(job), context("pull_request")),
				true,
			);
	});

	it("does not skip a covered job for outputs from a failed route", () => {
		const failedRoute = (path: string) =>
			path === "needs.route.result"
				? "failure"
				: path === "needs.route.outputs.attested"
					? "true"
					: path === "needs.route.outputs.attested-jobs"
						? JSON.stringify(COVERED_JOBS)
						: "";
		for (const job of COVERED_JOBS)
			assert.equal(
				evaluateExpression(skipWhenAttested(job), failedRoute),
				true,
				job,
			);
	});

	it("refuses a context it has no value for, and a function it does not know", () => {
		const pr = context("pull_request");
		for (const expression of [
			"github.actor",
			"runner.os",
			"needs.ci-runner-image.result",
			"hashFiles('pnpm-lock.yaml')",
			"github.event_name ==",
			"(github.event_name",
			"github.event_name 'x'",
			"a ? b : c",
		])
			assert.throws(
				() => evaluateExpression(expression, pr),
				ExpressionError,
				expression,
			);
	});

	it("follows GitHub's rules for the operators the jobs use", () => {
		const values = {
			run: "true",
			match: "",
			shards: "[0, 1, 2]",
		};
		const at = context("pull_request", values);
		const value = (expression: string) => evaluateExpression(expression, at);
		assert.equal(value("github.event_name == 'pull_request'"), true);
		assert.equal(value("github.event_name == 'PULL_REQUEST'"), true);
		assert.equal(value("github.event_name != 'push'"), true);
		assert.equal(
			value(
				"github.event_name == 'pull_request' || github.event_name == 'merge_group'",
			),
			true,
		);
		assert.equal(value("steps.scope.outputs.run == 'true'"), true);
		assert.equal(value("steps.scope.outputs.match != 'true'"), true);
		assert.equal(value("steps.unknown.outputs.anything == ''"), true);
		assert.equal(
			value("!cancelled() && always() && success() && !failure()"),
			true,
		);
		assert.equal(value("env.match == '' && env.run"), "true");
		assert.equal(value("'' || 'fallback'"), "fallback");
		assert.equal(value("'it''s'"), "it's");
		assert.equal(value("true && 'yes' || 'no'"), "yes");
		assert.equal(value("false && 'yes' || 'no'"), "no");
		assert.equal(value("null == ''"), true);
		assert.equal(value('contains(\'["a","b"]\', \'"a"\')'), true);
		assert.equal(value("contains('[\"ab\"]', '\"a\"')"), false);
		assert.deepEqual(
			value("fromJSON(steps.scope.outputs.shards || '[9]')"),
			[0, 1, 2],
		);
		assert.deepEqual(value("fromJSON(steps.scope.outputs.none || '[9]')"), [9]);
		assert.equal(
			value(
				'contains(fromJSON(\'["push","merge_group"]\'), github.event_name)',
			),
			false,
		);
		assert.equal(conditionHolds(undefined, at), true);
		assert.equal(
			conditionHolds("${{ github.event_name == 'push' }}", at),
			false,
		);
		assert.equal(
			conditionHolds("github.event_name == 'pull_request'", at),
			true,
		);
	});
});
