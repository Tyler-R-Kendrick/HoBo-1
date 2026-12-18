import assert from "node:assert/strict";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	CANONICAL_ENTRY_JOB_DRAFT_IF,
	draftGateEntryJobs,
	gateRelayIf,
	gateRelayRunsOn,
	jobLevelIfHasRequiredDraftGate,
	LINUX_RELAY_INPUTS,
	type LintActionsResult,
	lintActionsRepository,
	normalizeDraftIfExpression,
	REQUIRED_JOB_DRAFT_IF_MESSAGE,
	REQUIRED_PULL_REQUEST_TYPES,
	relayIf,
	relayRunsOn,
} from "../checks/lint-actions.ts";
import { evaluateExpression } from "../ci/attested-jobs.mts";
import { testRunner } from "./support/test-runner.ts";

const { describe, it } = await testRunner();

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const workflowDir = join(repoRoot, ".github", "workflows");

const pullRequestOn =
	"on:\n  pull_request:\n    types: [opened, synchronize, reopened, ready_for_review, converted_to_draft]\n  push:\n    branches: [main]\n";

const relayUses =
	"relayrunner/actions/.github/workflows/relay.yml@75ca5b9bd0fefa7ef9d4dcac71d8d25841d70edf";

function relayedJob({
	id,
	condition,
	needs = [],
	steps,
}: {
	id: string;
	condition?: string | undefined;
	needs?: readonly string[];
	steps: string;
}): string {
	const relay = `relay-${id}`;
	const relayNeeds =
		needs.length > 0 ? `    needs: [${needs.join(", ")}]\n` : "";
	const relayCondition =
		condition === undefined ? "" : `    if: ${condition}\n`;
	const gate = /\balways\(\)/.test(condition ?? "");
	const jobIf = gate ? gateRelayIf(relay) : relayIf(relay);
	const defaultRunner = id !== "actions-lock";
	const runsOn =
		gate && !defaultRunner ? gateRelayRunsOn(relay) : relayRunsOn(relay);
	const inputs = defaultRunner
		? ""
		: `    with:\n${LINUX_RELAY_INPUTS.map(([provider, label]) => `      ${provider}: ${label}\n`).join("")}`;
	return `  ${relay}:\n${relayNeeds}${relayCondition}    permissions: {}\n    uses: ${relayUses}\n${inputs}  ${id}:\n    needs: [${[relay, ...needs].join(", ")}]\n    if: ${jobIf}\n    runs-on: ${runsOn}\n    steps:\n${steps}`;
}

const routeSteps =
	"      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1\n        with:\n          persist-credentials: false\n      - id: route\n        uses: ./.github/actions/route-runner\n";
const routeJob = (condition?: string | undefined, extraSteps = ""): string =>
	relayedJob({ id: "route", condition, steps: `${routeSteps}${extraSteps}` });
const routeJobGood = routeJob(
	"${{ github.event_name != 'pull_request' || github.event.pull_request.draft == false }}",
);

const actionsLockOn = `on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review, converted_to_draft]
  merge_group:
`;
const actionsLockJob = (jobIf: string) =>
	relayedJob({
		id: "actions-lock",
		condition: `\${{ ${jobIf} }}`,
		steps:
			"      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1\n        with:\n          persist-credentials: false\n          fetch-depth: 1\n      - run: echo ok\n",
	});

function jobIdsFromText(text: string): string[] {
	const lines = text.split(/\r?\n/);
	const jobsIndex = lines.indexOf("jobs:");
	assert.notEqual(jobsIndex, -1);
	return lines
		.slice(jobsIndex + 1)
		.filter((line) => /^ {2}[A-Za-z0-9_-]+:$/.test(line))
		.map((line) => line.slice(2, -1));
}

function draftGatedBlocks(
	file: string,
	text: string,
): ReadonlyArray<readonly [string, readonly string[]]> {
	const jobIds = jobIdsFromText(text);
	const entryJobIds = jobIds.filter(
		(id) =>
			!jobBlockFromText(text, id).some((line) => line.startsWith("    needs:")),
	);
	return draftGateEntryJobs(file, jobIds, entryJobIds).map((id) => {
		const checked =
			entryJobIds.includes(id) || !jobIds.includes(`relay-${id}`)
				? id
				: `relay-${id}`;
		return [checked, jobBlockFromText(text, checked)] as const;
	});
}

function workflowsWithPullRequest(): string[] {
	return readdirSync(workflowDir)
		.filter((name) => /\.ya?ml$/i.test(name))
		.filter((name) =>
			/^\s*pull_request:/m.test(readFileSync(join(workflowDir, name), "utf8")),
		)
		.sort();
}

function jobBlockFromText(text: string, jobId: string): string[] {
	const lines = text.split(/\r?\n/);
	const jobsIndex = lines.indexOf("jobs:");
	assert.notEqual(jobsIndex, -1);
	const start = lines.findIndex(
		(line, index) => index > jobsIndex && line === `  ${jobId}:`,
	);
	assert.notEqual(start, -1);
	const nextJob = lines.findIndex(
		(line, index) => index > start && /^ {2}[A-Za-z0-9_-]+:$/.test(line),
	);
	return lines.slice(start, nextJob === -1 ? lines.length : nextJob);
}

function errLines(stderr: string): string[] {
	return stderr
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line.startsWith("ERR "));
}

function draftGateErrors(stderr: string): string[] {
	return errLines(stderr).filter((line) =>
		line.includes("must skip draft pull_request runs"),
	);
}

function nonDraftGateErrors(stderr: string): string[] {
	return errLines(stderr).filter(
		(line) => !line.includes("must skip draft pull_request runs"),
	);
}

async function lintFixtureWorkflow(
	file: string,
	body: string,
): Promise<LintActionsResult> {
	const root = mkdtempSync(join(tmpdir(), "hobo-draft-pr-lint-"));
	try {
		const dir = join(root, ".github", "workflows");
		mkdirSync(dir, { recursive: true });
		mkdirSync(join(root, ".github", "actions", "route-runner"), {
			recursive: true,
		});
		writeFileSync(
			join(root, ".github", "actions", "route-runner", "action.yml"),
			"name: route\nruns:\n  using: composite\n  steps:\n    - run: echo route\n",
		);
		writeFileSync(
			join(dir, file),
			`name: fixture\npermissions:\n  contents: read\n${body}`,
			"utf8",
		);
		process.env.HOBO_LINT_ACTIONS_SKIP_REMOTE_PIN_VERIFY = "1";
		return await lintActionsRepository(root);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

function assertDraftPolicyOnlyFailure(
	result: LintActionsResult,
	jobRef: string,
): void {
	assert.equal(result.exitCode, 1, result.stderr);
	assert.deepEqual(
		nonDraftGateErrors(result.stderr),
		[],
		`unexpected non-draft lint errors:\n${result.stderr}`,
	);
	const draftErrors = draftGateErrors(result.stderr);
	assert.equal(draftErrors.length, 1, result.stderr);
	assert.match(draftErrors[0] ?? "", new RegExp(jobRef));
	assert.ok((draftErrors[0] ?? "").includes(REQUIRED_JOB_DRAFT_IF_MESSAGE));
}

describe("draft pull request CI policy", () => {
	it("schedules zero HoBo CI Fabric jobs for draft pull_request events", () => {
		const text = readFileSync(join(workflowDir, "hobo-ci.yml"), "utf8");
		const values = new Map<string, string | boolean>([
			["github.event_name", "pull_request"],
			["github.event.pull_request.draft", true],
			["github.event.action", "synchronize"],
			["needs.route.result", "skipped"],
		]);
		const gated = draftGatedBlocks("hobo-ci.yml", text);
		assert.ok(gated.length > 0);
		for (const [jobId, block] of gated) {
			assert.match(jobId, /^(?:relay-|required-checks$|stack-top$)/u);
			assert.equal(
				jobLevelIfHasRequiredDraftGate("hobo-ci.yml", jobId, block),
				true,
				jobId,
			);
			assert.equal(
				evaluateExpression(
					CANONICAL_ENTRY_JOB_DRAFT_IF,
					(path) => values.get(path) ?? null,
				),
				false,
				jobId,
			);
		}
		assert.equal(
			evaluateExpression(
				"always() && (github.event_name == 'merge_group' || (github.event_name == 'pull_request' && github.event.pull_request.draft == false))",
				(path) => values.get(path) ?? null,
			),
			false,
			"pr-gate",
		);
	});

	it("starts the HoBo CI Fabric route for ready pull_request events", () => {
		for (const action of [
			"ready_for_review",
			"synchronize",
			"opened",
		] as const) {
			const values = new Map<string, string | boolean>([
				["github.event_name", "pull_request"],
				["github.event.pull_request.draft", false],
				["github.event.action", action],
			]);
			assert.equal(
				evaluateExpression(
					CANONICAL_ENTRY_JOB_DRAFT_IF,
					(path) => values.get(path) ?? null,
				),
				true,
				action,
			);
		}
	});

	it("does not run draft heads, even when the old opt-in label is added", () => {
		for (const [event, draft, action, label, expected] of [
			["pull_request", true, "opened", "", false],
			["pull_request", true, "synchronize", "", false],
			["pull_request", true, "labeled", "other", false],
			["pull_request", true, "labeled", "ci:run-draft-checks", false],
			["pull_request", true, "converted_to_draft", "", false],
			["pull_request", false, "ready_for_review", "", true],
			["merge_group", false, "checks_requested", "", true],
		] as const) {
			const values = new Map<string, string | boolean>([
				["github.event_name", event],
				["github.event.pull_request.draft", draft],
				["github.event.action", action],
				["github.event.label.name", label],
			]);
			assert.equal(
				evaluateExpression(
					CANONICAL_ENTRY_JOB_DRAFT_IF,
					(path) => values.get(path) ?? null,
				),
				expected,
			);
		}
	});

	it("skips the required PR impact gate on drafts but keeps it fail-closed for ready PRs and the queue", () => {
		const text = readFileSync(
			"scripts/test/fixtures/legacy-hobo-fabric.yml",
			"utf8",
		);
		const relay = jobBlockFromText(text, "relay-pr-gate").join("\n");
		const block = jobBlockFromText(text, "pr-gate").join("\n");
		assert.match(
			relay,
			/always\(\).*github\.event\.pull_request\.draft == false/u,
		);
		assert.match(
			block,
			/if: \$\{\{ !cancelled\(\) && needs\.relay-pr-gate\.result != 'skipped' \}\}/u,
		);
		assert.match(
			block,
			/runs-on: \$\{\{ needs\.relay-pr-gate\.outputs\.runner \}\}/u,
		);
		assert.match(
			block,
			/^ {4}needs: \[relay-pr-gate, route, lanes, lanes-privileged\]$/mu,
		);
		assert.match(
			block,
			/\[ "\$ROUTE_RESULT" = "success" \] \|\| \{[^}]*exit 1; \}/u,
		);
		for (const [planned, result] of [
			["LANES_ANY", "LANES_RESULT"],
			["PRIVILEGED_ANY", "PRIVILEGED_RESULT"],
		])
			assert.ok(
				block.includes(
					`case "$${planned}:$${result}" in\n            true:success|false:skipped) ;;\n            *) echo`,
				),
				`${planned} must be planned-and-green or unplanned-and-skipped`,
			);
	});

	it("validates a pull request stack once, on its top layer, against main", () => {
		const text = readFileSync(join(workflowDir, "hobo-ci.yml"), "utf8");
		assert.doesNotMatch(
			text.split("\n  merge_group:\n")[0] ?? "",
			/^ {2}pull_request:\n {4}branches:/mu,
		);
		const jobIf = (jobId: string) =>
			(
				jobBlockFromText(text, jobId)
					.find((line) => line.startsWith("    if: "))
					?.slice("    if: ".length) ?? ""
			).replace(/^\$\{\{\s*([\s\S]*?)\s*\}\}$/u, "$1");
		const scenarios = [
			["push", "", "", false, true, false],
			["merge_group", "", "", false, true, true],
			["pull_request", "main", "", false, true, true],
			["pull_request", "feature/lower", "true", true, false, false],
			["pull_request", "feature/lower", "false", true, true, true],
			["pull_request", "feature/lower", "", true, true, true],
		] as const;
		for (const [event, base, below, stack, validate, report] of scenarios) {
			const values = new Map<string, string | boolean>([
				["github.event_name", event],
				["github.event.pull_request.draft", false],
				["github.event.pull_request.base.ref", base],
				["github.run_attempt", "1"],
				["needs.stack-top.result", stack ? "success" : "skipped"],
				["needs.stack-top.outputs.below", below],
			]);
			const read = (path: string) => values.get(path) ?? null;
			const at = `${event} into ${base || "-"} with below=${below || "-"}`;
			assert.equal(evaluateExpression(jobIf("stack-top"), read), stack, at);
			assert.equal(
				evaluateExpression(jobIf("relay-validate"), read),
				validate,
				at,
			);
			assert.equal(
				evaluateExpression(jobIf("required-checks"), read),
				report,
				at,
			);
		}
		const dependents = [
			...(text.split("\njobs:\n")[1] ?? "").matchAll(/^ {2}([a-z][\w-]*):$/gmu),
		]
			.map(([, jobId]) => jobId ?? "")
			.filter((jobId) =>
				jobBlockFromText(text, jobId).some((line) =>
					line.startsWith("    needs: "),
				),
			);
		assert.ok(dependents.includes("relay-validate-parts"));
		for (const jobId of dependents) {
			assert.match(
				jobIf(jobId),
				/!cancelled\(\)|always\(\)|failure\(\)/u,
				`${jobId} runs after a skipped stack-top job`,
			);
		}
		const steps = jobBlockFromText(text, "validate").join("\n");
		assert.match(
			steps,
			/if: github\.event_name == 'pull_request' && github\.event\.pull_request\.base\.ref != 'main'\n {8}run: \|\n {10}set -euo pipefail\n {10}base="\$\(git merge-base refs\/remotes\/origin\/main HEAD\)"\n {10}echo "PR_STACK_BASE=\$base" >> "\$GITHUB_ENV"/u,
		);
	});

	it("keeps the label-gated examples E2E fixture out of pull request and merge queue CI", () => {
		const text = readFileSync(join(workflowDir, "examples-e2e.yml"), "utf8");
		assert.doesNotMatch(text, /^\s*(?:pull_request|merge_group):/mu);
		assert.doesNotMatch(
			readFileSync(join(workflowDir, "hobo-ci.yml"), "utf8"),
			/^\s+types: \[[^\]]*\blabeled\b/mu,
		);
		const lane = JSON.parse(
			readFileSync(
				join(repoRoot, "scripts", "ci", "lanes", "examples-hello-bindle.json"),
				"utf8",
			),
		);
		assert.deepEqual(lane.events, []);
	});

	it("rejects a pull_request.types list that still listens on labeled", async () => {
		const withLabel = pullRequestOn.replace(
			"converted_to_draft]",
			"converted_to_draft, labeled]",
		);
		const result = await lintFixtureWorkflow(
			"hobo-ci.yml",
			`${withLabel}jobs:\n${routeJobGood}`,
		);
		assert.equal(result.exitCode, 1);
		assert.match(result.stderr, /pull_request\.types must match/u);
	});

	it("does not start always-running aggregate jobs on drafts", () => {
		for (const [file, id, queue] of [
			["hobo-ci.yml", "required-checks", true],
		] as const) {
			const text = readFileSync(join(workflowDir, file), "utf8");
			const block = jobBlockFromText(text, id);
			const line = block.find((entry) => entry.startsWith("    if:"));
			assert.ok(line, `${file}:${id} must have a job condition`);
			const expression = line
				.replace(/^\s*if:\s*/, "")
				.replace(/^\$\{\{\s*/, "")
				.replace(/\s*\}\}$/, "");
			for (const [event, draft, expected] of [
				["pull_request", true, false],
				["pull_request", false, true],
				["merge_group", false, queue],
			] as const) {
				const values = new Map<string, string | boolean>([
					["github.event_name", event],
					["github.event.pull_request.draft", draft],
				]);
				assert.equal(
					evaluateExpression(expression, (path) => values.get(path) ?? null),
					expected,
					`${file}:${id} ${event} draft=${draft}`,
				);
			}
		}
	});

	it("rejects the old label-based draft override", async () => {
		const oldRoute = routeJob(
			"${{ github.event_name != 'pull_request' || github.event.pull_request.draft == false || (github.event.action == 'labeled' && github.event.label.name == 'ci:run-draft-checks') }}",
		);
		assertDraftPolicyOnlyFailure(
			await lintFixtureWorkflow(
				"hobo-ci.yml",
				`${pullRequestOn}jobs:\n${oldRoute}`,
			),
			"hobo-ci.yml:.*: job relay-route",
		);
	});

	it("rejects an aggregate gate that starts after a skipped draft route", async () => {
		const gate = relayedJob({
			id: "pr-gate",
			condition:
				"${{ always() && (github.event_name == 'pull_request' || github.event_name == 'merge_group') }}",
			needs: ["route"],
			steps: "      - run: echo ok\n",
		});
		const result = await lintFixtureWorkflow(
			"hobo-ci.yml",
			`${pullRequestOn}jobs:\n${routeJobGood}${gate}`,
		);
		assert.equal(result.exitCode, 1, result.stderr);
		assert.match(
			result.stderr,
			/job relay-pr-gate must skip draft pull_request runs/u,
		);
	});

	it("rejects a new job that overrides the skipped route with a status function", async () => {
		const gate = relayedJob({
			id: "extra",
			condition: "${{ !cancelled() }}",
			needs: ["route"],
			steps: "      - run: echo ok\n",
		});
		const result = await lintFixtureWorkflow(
			"hobo-ci.yml",
			`${pullRequestOn}jobs:\n${routeJobGood}${gate}`,
		);
		assert.equal(result.exitCode, 1, result.stderr);
		assert.deepEqual(nonDraftGateErrors(result.stderr), [], result.stderr);
		assert.match(
			result.stderr,
			/job relay-extra must skip draft pull_request runs/u,
		);
	});

	it("lists every workflow that listens on pull_request", () => {
		assert.deepEqual(workflowsWithPullRequest(), ["hobo-ci.yml"]);
		assert.deepEqual(
			readdirSync(workflowDir)
				.filter((name) => /\.ya?ml$/i.test(name))
				.filter((name) =>
					/^\s*merge_group:/m.test(
						readFileSync(join(workflowDir, name), "utf8"),
					),
				),
			["hobo-ci.yml"],
		);
	});

	it("requires ready_for_review and the job-level draft gate on each entry job", () => {
		for (const file of workflowsWithPullRequest()) {
			const text = readFileSync(join(workflowDir, file), "utf8");
			for (const type of REQUIRED_PULL_REQUEST_TYPES) {
				assert.match(
					text,
					new RegExp(`\\b${type}\\b`),
					`${file} must declare pull_request.types ${type}`,
				);
			}
			for (const [jobId, block] of draftGatedBlocks(file, text)) {
				assert.equal(
					jobLevelIfHasRequiredDraftGate(file, jobId, block),
					true,
					`${file} job ${jobId} must match the canonical or allowlisted job-level draft if`,
				);
			}
		}
	});

	it("rejects a route job if of only draft == false", async () => {
		const body = `${pullRequestOn}jobs:\n${routeJob("${{ github.event.pull_request.draft == false }}")}`;
		assertDraftPolicyOnlyFailure(
			await lintFixtureWorkflow("hobo-ci.yml", body),
			"hobo-ci.yml:.*: job relay-route",
		);
	});

	it("rejects a draft check on a step if instead of the job if", async () => {
		const body = `${pullRequestOn}jobs:\n${routeJob(undefined, "      - if: ${{ github.event.pull_request.draft == false }}\n        run: echo ok\n")}`;
		assertDraftPolicyOnlyFailure(
			await lintFixtureWorkflow("hobo-ci.yml", body),
			"hobo-ci.yml:.*: job relay-route",
		);
	});

	it("rejects a route if missing the event_name guard", async () => {
		const body = `${pullRequestOn}jobs:\n${routeJob("${{ github.event.pull_request.draft == false && github.event_name == 'pull_request' }}")}`;
		assertDraftPolicyOnlyFailure(
			await lintFixtureWorkflow("hobo-ci.yml", body),
			"hobo-ci.yml:.*: job relay-route",
		);
	});

	it("rejects a route conjunct that adds event_name == pull_request after the OR gate", async () => {
		const body = `${pullRequestOn}jobs:\n${routeJob("${{ (github.event_name != 'pull_request' || github.event.pull_request.draft == false || (github.event.action == 'labeled' && github.event.label.name == 'ci:run-draft-checks')) && github.event_name == 'pull_request' }}")}`;
		assertDraftPolicyOnlyFailure(
			await lintFixtureWorkflow("hobo-ci.yml", body),
			"hobo-ci.yml:.*: job relay-route",
		);
	});

	it("rejects an actions-lock AND draft gate that skips merge_group", async () => {
		const body = `${actionsLockOn}jobs:\n${actionsLockJob("github.event_name == 'pull_request' && github.event.pull_request.draft == false")}`;
		assertDraftPolicyOnlyFailure(
			await lintFixtureWorkflow("actions-lock.yml", body),
			"actions-lock.yml:.*: job relay-actions-lock",
		);
	});

	it("accepts the canonical job-level draft gate on the route's relay", async () => {
		const block = jobBlockFromText(
			`name: x\n${pullRequestOn}jobs:\n${routeJobGood}`,
			"relay-route",
		);
		assert.equal(
			jobLevelIfHasRequiredDraftGate("hobo-ci.yml", "relay-route", block),
			true,
		);
		const result = await lintFixtureWorkflow(
			"hobo-ci.yml",
			`${pullRequestOn}jobs:\n${routeJobGood}`,
		);
		assert.equal(result.exitCode, 0, result.stderr);
		assert.equal(
			normalizeDraftIfExpression(CANONICAL_ENTRY_JOB_DRAFT_IF),
			CANONICAL_ENTRY_JOB_DRAFT_IF,
		);
	});

	it("passes actions lint on the repository workflows", async () => {
		process.env.HOBO_LINT_ACTIONS_SKIP_REMOTE_PIN_VERIFY = "1";
		const result = await lintActionsRepository(repoRoot);
		assert.equal(result.exitCode, 0, `${result.stderr}\n${result.stdout}`);
	});
});
