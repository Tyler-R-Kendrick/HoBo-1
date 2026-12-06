import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GIT_LOCATION_VARIABLES } from "../ci/local-attest.mts";
import { testRunner } from "./support/test-runner.ts";

const { describe, it } = await testRunner();

// Git sets GIT_DIR, GIT_INDEX_FILE and the like for the hooks it runs. These
// tests run from pre-commit too, and every git command they start (their own
// or a script's) must act on its own repository, never the one being committed.
for (const name of GIT_LOCATION_VARIABLES) delete process.env[name];

const workflow = readFileSync(".github/workflows/hobo-ci.yml", "utf8");
const cacheAction = readFileSync(
	".github/actions/turbo-cache/action.yml",
	"utf8",
);

function job(name: string): string {
	const lines = workflow.split("\n");
	const start = lines.indexOf(`  ${name}:`);
	assert.ok(start >= 0, `missing job ${name}`);
	const rest = lines.slice(start + 1);
	const end = rest.findIndex((line) => /^  [A-Za-z0-9_-]+:$/u.test(line));
	return rest.slice(0, end < 0 ? rest.length : end).join("\n");
}

function shellForStep(block: string, name: string): string {
	const start = block.indexOf(`      - name: ${name}\n`);
	assert.ok(start >= 0, `missing step ${name}`);
	const step = block.slice(start);
	const match = step.match(/\n        run: \|\n((?: {10}[^\n]*\n?)+)/u);
	const body = match?.[1];
	assert.ok(body !== undefined, `missing shell for ${name}`);
	return body.replace(/^ {10}/gmu, "");
}

function stepTimeoutMinutes(block: string, name: string): number {
	const start = block.indexOf(`      - name: ${name}\n`);
	assert.ok(start >= 0, `missing step ${name}`);
	const next = block.indexOf("\n      - ", start + 1);
	const step = block.slice(start, next < 0 ? block.length : next);
	const minutes = step.match(/^ {8}timeout-minutes: (\d+)$/mu)?.[1];
	assert.ok(minutes !== undefined, `step ${name} has no timeout-minutes`);
	return Number(minutes);
}

describe("merge-group required gate", () => {
	const planner = job("pr_gate_plan");
	const validation = job("pr_gate_validation");
	const workspace = job("workspace_tests");
	const affected = job("pr_affected");
	const gate = job("pr-gate");

	it("runs state-machine verification unless the plan rules it out or a green PR run is reused", () => {
		const verification = job("state-machine-verification");
		assert.match(verification, /pnpm run verify:state-machines/u);
		assert.match(
			verification,
			/needs: \[route, ci-runner-image, pr_gate_plan\]/u,
		);
		assert.match(verification, /matrix:/u);
		assert.match(
			verification,
			/--shard=\$\{SM_SHARD_INDEX\}\/\$\{SM_SHARD_TOTAL\}/u,
		);
		assert.match(verification, /--jobs=\$\(nproc\)/u);
		assert.match(verification, /--skills=\$\{SM_SKILLS\}/u);
		assert.match(verification, /\.hobo-cache\/state-machines/u);
		assert.match(verification, /~\/\.cache\/hobo-formal/u);
		assert.match(verification, /prefetch-formal-verification-tools\.mts/u);
		assert.match(verification, /FORMAL_MODEL_TIMEOUT_SEC: 600/u);
		assert.match(verification, /FORMAL_SKILL_TIMEOUT_SEC: 900/u);
		assert.match(
			verification,
			/--concurrency=\$\{HOBO_TURBO_BUILD_CONCURRENCY:-100%\}/u,
		);
		assert.doesNotMatch(verification, /--concurrency=1\b/u);
		const condition = verification.match(/^ {4}if: (.*)$/mu)?.[1] ?? "";
		assert.ok(
			condition.startsWith(
				"${{ !cancelled() && needs.route.result == 'success' && (github.event_name == 'pull_request' || github.event_name == 'merge_group')",
			),
			condition,
		);
		assert.ok(
			condition.includes(
				"&& !(needs.pr_gate_plan.result == 'success' && needs.pr_gate_plan.outputs.state_machines == 'false')",
			),
			condition,
		);
		assert.ok(
			condition.includes(
				"&& !(needs.route.outputs.pr-fabric-green == 'true' && github.event_name == 'merge_group')",
			),
			condition,
		);
		assert.ok(
			condition.endsWith(
				"&& needs.route.outputs.phase-reuse-green != 'true' }}",
			),
			condition,
		);
		assert.doesNotMatch(condition, /attested/u);
		assert.match(
			planner,
			/state_machines: \$\{\{ steps\.state-machine-scope\.outputs\.needed \}\}/u,
		);
		assert.match(
			gate,
			/STATE_MACHINES: \$\{\{ needs\.pr_gate_plan\.outputs\.state_machines \}\}/u,
		);
	});

	it("decides the plan's state-machine output from the event's base and keeps it true on any doubt", () => {
		const decide = shellForStep(
			planner,
			"Decide whether state-machine verification is needed",
		);
		assert.match(decide, /needed=true/u);
		assert.match(
			decide,
			/scripts\/ci\/state-machine-scope\.mts --plan\)" \|\| plan_json=""/u,
		);
		const directory = mkdtempSync(join(tmpdir(), "hobo-state-machine-plan-"));
		try {
			const output = join(directory, "output");
			for (const [event, prBase, mergeBase] of [
				["pull_request", "", "HEAD"],
				["merge_group", "HEAD", ""],
				["pull_request", "0000000000000000000000000000000000000000", ""],
			] as const) {
				writeFileSync(output, "");
				const run = spawnSync("bash", ["-c", decide], {
					encoding: "utf8",
					env: {
						...process.env,
						EVENT_NAME: event,
						PR_BASE: prBase,
						MERGE_BASE: mergeBase,
						GITHUB_OUTPUT: output,
					},
				});
				assert.equal(run.status, 0, run.stderr);
				assert.equal(
					readFileSync(output, "utf8"),
					"needed=true\nskills=\nshards=[0, 1, 2, 3]\n",
					`${event} pr=${prBase} merge=${mergeBase}`,
				);
			}
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it("accepts skipped state-machine verification only for a successful plan that ruled it out or a reused green PR run", () => {
		const verification = job("state-machine-verification");
		assert.match(gate, /needs: \[[^\]]*state-machine-verification/u);
		assert.match(verification, /github\.event_name == 'merge_group'/u);
		const script = shellForStep(
			gate,
			"Require successful validation and workspace tests",
		);
		type Case = Readonly<{
			event: string;
			result: string;
			route: string;
			plan: string;
			needed: string;
			fabric: string;
			jobs: string;
		}>;
		const cases: Case[] = [];
		for (const event of ["pull_request", "merge_group"])
			for (const result of [
				"success",
				"failure",
				"cancelled",
				"skipped",
				"timed_out",
				"",
			])
				for (const route of ["success", "failure"])
					for (const plan of ["success", "skipped", "failure"])
						for (const needed of ["false", "true", "", "FALSE"])
							for (const fabric of ["true", "false"])
								for (const jobs of [
									'["state-machine-verification"]',
									'["pr_gate_plan","state-machine-verification"]',
								])
									cases.push({
										event,
										result,
										route,
										plan,
										needed,
										fabric,
										jobs,
									});
		const quote = (text: string) => `'${text}'`;
		const driver = [
			"gate() {",
			'  ( export EVENT_NAME="$1" FORMAL_RESULT="$2" ROUTE_RESULT="$3" PLAN_RESULT="$4"',
			'    export STATE_MACHINES="$5" PR_FABRIC="$6" ATTESTED=true ATTESTED_JOBS="$7"',
			'    export AFFECTED_RESULT=$([ "$1" = pull_request ] && echo success || echo skipped)',
			"    export VALIDATION_RESULT=success WORKSPACE_RESULT=success SCRIPTS_RESULT=success SMOKE_RESULT=skipped SMOKE_PLANNED=false",
			script,
			"  ) >/dev/null 2>&1",
			"  echo $?",
			"}",
			...cases.map(
				(entry) =>
					`gate ${[entry.event, entry.result, entry.route, entry.plan, entry.needed, entry.fabric, entry.jobs].map(quote).join(" ")}`,
			),
		].join("\n");
		const directory = mkdtempSync(join(tmpdir(), "hobo-state-machine-gate-"));
		try {
			writeFileSync(join(directory, "table.sh"), driver);
			const run = spawnSync("bash", [join(directory, "table.sh")], {
				encoding: "utf8",
				maxBuffer: 64 * 1024 * 1024,
			});
			assert.equal(run.status, 0, run.stderr);
			const exits = run.stdout.trim().split("\n");
			assert.equal(exits.length, cases.length);
			let acceptedSkips = 0;
			for (const [index, entry] of cases.entries()) {
				const reused =
					entry.event === "merge_group" &&
					entry.route === "success" &&
					entry.fabric === "true";
				const planPassed =
					entry.plan === "success" ||
					(entry.plan === "skipped" &&
						((entry.route === "success" &&
							entry.jobs.includes('"pr_gate_plan"')) ||
							reused));
				const ruledOut =
					entry.route === "success" &&
					entry.plan === "success" &&
					entry.needed === "false";
				const expected =
					planPassed &&
					(entry.result === "success" ||
						(entry.result === "skipped" && (ruledOut || reused)));
				assert.equal(exits[index] === "0", expected, JSON.stringify(entry));
				if (expected && entry.result === "skipped") acceptedSkips += 1;
			}
			assert.ok(acceptedSkips > 0);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it("rejects fully skipped pull request checks even for a draft", () => {
		const script = shellForStep(
			gate,
			"Require successful validation and workspace tests",
		);
		const skipped = {
			EVENT_NAME: "pull_request",
			ROUTE_RESULT: "skipped",
			PLAN_RESULT: "skipped",
			VALIDATION_RESULT: "skipped",
			WORKSPACE_RESULT: "skipped",
			AFFECTED_RESULT: "skipped",
			SCRIPTS_RESULT: "skipped",
			FORMAL_RESULT: "skipped",
			SMOKE_RESULT: "skipped",
			ATTESTED: "",
			ATTESTED_JOBS: "",
			PR_FABRIC: "",
			STATE_MACHINES: "",
		};
		const run = (draft: string, extra: Record<string, string> = {}) =>
			spawnSync("bash", ["-c", script], {
				encoding: "utf8",
				env: {
					...process.env,
					...skipped,
					PULL_REQUEST_DRAFT: draft,
					...extra,
				},
			});
		for (const draft of ["true", "false", ""]) {
			const rejected = run(draft);
			assert.notEqual(rejected.status, 0, draft);
			assert.match(rejected.stderr, /PR impact plan did not succeed: skipped/u);
		}
		const failedPlan = run("true", { PLAN_RESULT: "failure" });
		assert.notEqual(failedPlan.status, 0);
		assert.match(failedPlan.stderr, /PR impact plan did not succeed: failure/u);
		const mergeGroup = run("true", { EVENT_NAME: "merge_group" });
		assert.notEqual(mergeGroup.status, 0);
		assert.match(mergeGroup.stderr, /PR impact plan did not succeed: skipped/u);
	});

	it("requires the plan, validation, all workspace shards, and the PR package lanes", () => {
		assert.match(planner, /needs: \[route\]/u);
		assert.match(
			planner,
			/merge_scope: \$\{\{ steps\.merge-group-base\.outputs\.scope \}\}/u,
		);
		assert.match(
			planner,
			/shards: \$\{\{ steps\.shard-plan\.outputs\.shards \}\}/u,
		);
		assert.match(
			planner,
			/pr_base: \$\{\{ steps\.scm-base\.outputs\.base \}\}/u,
		);
		assert.match(
			planner,
			/merge_base: \$\{\{ steps\.merge-group-base\.outputs\.base \}\}/u,
		);
		assert.match(
			planner,
			/merge_tests: \$\{\{ steps\.merge-group-base\.outputs\.tests \}\}/u,
		);
		const planUsesNodeBuiltinsOnly =
			"pr_gate_plan uses node builtins only, without dependency installation or Turbo tasks";
		assert.doesNotMatch(
			planner,
			/pnpm-install\.mts/u,
			planUsesNodeBuiltinsOnly,
		);
		assert.doesNotMatch(planner, /deps-layer\.mts/u, planUsesNodeBuiltinsOnly);
		assert.doesNotMatch(planner, /turbo-cache/u, planUsesNodeBuiltinsOnly);
		assert.match(
			validation,
			/needs: \[route, ci-runner-image, pr_gate_plan\]/u,
		);
		assert.match(validation, /needs\.pr_gate_plan\.result == 'success'/u);
		assert.match(validation, /name: S0 gate set/u);
		assert.match(
			validation,
			/pnpm agent:check -- --base="\$BASE" --external-workspace-tests/u,
		);
		assert.match(
			validation,
			/SCOPE: \$\{\{ needs\.pr_gate_plan\.outputs\.merge_scope \}\}/u,
		);
		assert.match(
			validation,
			/BASE: \$\{\{ needs\.pr_gate_plan\.outputs\.merge_base \}\}/u,
		);
		assert.match(workspace, /needs: \[route, ci-runner-image, pr_gate_plan\]/u);
		assert.match(workspace, /needs\.pr_gate_plan\.result == 'success'/u);
		assert.doesNotMatch(workspace, /needs\.pr_gate_validation\.result/u);
		assert.match(workspace, /needs\.pr_gate_plan\.outputs\.merge_base/u);
		assert.match(workspace, /needs\.pr_gate_plan\.outputs\.merge_tests/u);
		assert.match(workspace, /needs\.pr_gate_plan\.outputs\.pr_base/u);
		assert.match(workspace, /fail-fast: false/u);
		assert.match(workspace, /scripts\/ci\/dependent-tests\.mts/u);
		assert.match(affected, /needs: \[route, ci-runner-image, pr_gate_plan\]/u);
		assert.match(
			affected,
			/turbo run build typecheck lint test:unit test:schema test:contract:consumer/u,
		);
		assert.match(
			gate,
			/needs: \[route, pr_gate_plan, pr_gate_validation, workspace_tests, pr_affected, scripts-tests, state-machine-verification, merge-group-smoke\]/u,
		);
		assert.match(gate, /if: \$\{\{ always\(\)/u);
	});

	it("runs the planned shards, all eight when the plan is missing, and splits by job position", () => {
		const plan = planner.slice(
			planner.indexOf("name: Plan workspace test shards"),
		);
		// Every way of not having a plan keeps the eight shards.
		assert.match(plan, /shards='\[0, 1, 2, 3, 4, 5, 6, 7\]'/u);
		assert.match(plan, /--plan-shards=8\)" \|\| planned=""/u);
		assert.match(
			plan,
			/\[\[ "\$planned" =~ \^\\\[\[0-7\]\(,\\ \[0-7\]\)\*\\\]\$ \]\]/u,
		);
		assert.match(plan, /\[ "\$TESTS" = "affected" \] && \[ -n "\$BASE" \]/u);
		assert.match(
			workspace,
			/shard: \$\{\{ fromJSON\(needs\.pr_gate_plan\.outputs\.shards \|\| '\[0, 1, 2, 3, 4, 5, 6, 7\]'\) \}\}/u,
		);
		// The split follows the matrix GitHub actually built, not the plan's
		// own count: a list and a count could disagree and drop a suite.
		assert.match(workspace, /SHARD: \$\{\{ strategy\.job-index \}\}/u);
		assert.match(workspace, /SHARD_TOTAL: \$\{\{ strategy\.job-total \}\}/u);
		assert.equal(
			workspace.match(/--shard="\$SHARD\/\$SHARD_TOTAL"/gu)?.length,
			2,
		);
		assert.doesNotMatch(workspace, /--shard="\$SHARD\/8"/u);
	});

	it("leaves turbo concurrency to memory-env and gives merge-group shards independent saves", () => {
		const testsStep = workspace.slice(
			workspace.indexOf("name: Workspace tests"),
		);
		assert.doesNotMatch(testsStep, /HOBO_TURBO_CONCURRENCY:/u);
		for (const name of ["workspace_tests", "main_workspace_tests"])
			assert.match(job(name), /ci-runner-preflight/u, name);
		assert.match(
			workspace,
			/if: always\(\) && \(github\.event_name == 'merge_group' \|\| matrix\.shard == 0\) && steps\.turbo-prune\.outputs\.save != 'false'/u,
		);
		assert.match(
			job("main_workspace_tests"),
			/if: always\(\) && matrix\.shard == 0 && steps\.turbo-prune\.outputs\.save != 'false'/u,
		);
	});

	it("never treats a failed, cancelled, skipped, or unknown prerequisite as success", {
		timeout: 60_000,
	}, () => {
		const script = shellForStep(
			gate,
			"Require successful validation and workspace tests",
		);
		const statuses = [
			"success",
			"failure",
			"cancelled",
			"skipped",
			"timed_out",
			"",
		];
		for (const event of ["pull_request", "merge_group", "push"]) {
			for (const planResult of statuses) {
				for (const validationResult of statuses) {
					for (const workspaceResult of statuses) {
						for (const affectedResult of statuses) {
							const run = spawnSync("bash", ["-c", script], {
								env: {
									...process.env,
									EVENT_NAME: event,
									PLAN_RESULT: planResult,
									VALIDATION_RESULT: validationResult,
									WORKSPACE_RESULT: workspaceResult,
									AFFECTED_RESULT: affectedResult,
									SCRIPTS_RESULT: "success",
									FORMAL_RESULT: "success",
									SMOKE_RESULT: "skipped",
								},
							});
							const expected =
								planResult === "success" &&
								validationResult === "success" &&
								workspaceResult === "success" &&
								((event === "pull_request" && affectedResult === "success") ||
									(event === "merge_group" && affectedResult === "skipped"));
							assert.equal(
								run.status === 0,
								expected,
								`${event}/${planResult}/${validationResult}/${workspaceResult}/${affectedResult}`,
							);
						}
					}
				}
			}
		}
	});

	// With a verified signed local run, the covered jobs are skipped, not run.
	// The gate takes a skipped job only then, and a failed job never.
	it("accepts a skipped job only when the route job succeeded and reported it attested", {
		timeout: 60_000,
	}, () => {
		const script = shellForStep(
			gate,
			"Require successful validation and workspace tests",
		);
		const statuses = ["success", "failure", "cancelled", "skipped"];
		const routes = ["success", "failure", "skipped", ""];
		const flags = ["true", "false", ""];
		const lists = [
			'["pr_gate_plan","pr_gate_validation","workspace_tests","pr_affected","ci-guard"]',
			'["pr_gate_validation"]',
			'["ci-guard","secret-scan"]',
			// Ids that only contain a gate job's id are other jobs.
			'["pr_gate_validation_2","xworkspace_tests","pr_affected-old"]',
			"[]",
			"",
		];
		type Case = Readonly<{
			event: string;
			plan: string;
			validation: string;
			workspace: string;
			affected: string;
			route: string;
			flag: string;
			list: string;
		}>;
		const cases: Case[] = [];
		for (const event of ["pull_request", "merge_group", "push"])
			for (const plan of statuses)
				for (const validation of statuses)
					for (const workspace of statuses)
						for (const affected of statuses)
							for (const route of routes)
								for (const flag of flags)
									for (const list of lists)
										cases.push({
											event,
											plan,
											validation,
											workspace,
											affected,
											route,
											flag,
											list,
										});
		// One shell for the whole table: each case runs the gate's own script
		// in a subshell and prints its exit status.
		const quote = (text: string) => `'${text}'`;
		const driver = [
			"gate() {",
			'  ( export EVENT_NAME="$1" PLAN_RESULT="$2" VALIDATION_RESULT="$3" WORKSPACE_RESULT="$4"',
			'    export AFFECTED_RESULT="$5" ROUTE_RESULT="$6" ATTESTED="$7" ATTESTED_JOBS="$8"',
			// The scripts job's own cases: scripts-tests-job.test.ts.
			"    export SCRIPTS_RESULT=success",
			"    export FORMAL_RESULT=success SMOKE_RESULT=skipped",
			script,
			"  ) >/dev/null 2>&1",
			"  echo $?",
			"}",
			...cases.map(
				(entry) =>
					`gate ${[entry.event, entry.plan, entry.validation, entry.workspace, entry.affected, entry.route, entry.flag, entry.list].map(quote).join(" ")}`,
			),
		].join("\n");
		// From a file: the table is too long for one argument.
		const directory = mkdtempSync(join(tmpdir(), "hobo-gate-table-"));
		writeFileSync(join(directory, "table.sh"), driver);
		const run = spawnSync("bash", [join(directory, "table.sh")], {
			encoding: "utf8",
			maxBuffer: 64 * 1024 * 1024,
		});
		rmSync(directory, { recursive: true, force: true });
		assert.equal(run.status, 0, run.stderr);
		const exits = run.stdout.trim().split("\n");
		assert.equal(exits.length, cases.length);
		let acceptedSkips = 0;
		for (const [index, entry] of cases.entries()) {
			const jobs: string[] = entry.list === "" ? [] : JSON.parse(entry.list);
			const attested = (job: string) =>
				entry.route === "success" &&
				entry.flag === "true" &&
				jobs.includes(job);
			const passed = (result: string, job: string) =>
				result === "success" || (result === "skipped" && attested(job));
			const expected =
				passed(entry.plan, "pr_gate_plan") &&
				passed(entry.validation, "pr_gate_validation") &&
				passed(entry.workspace, "workspace_tests") &&
				((entry.event === "pull_request" &&
					passed(entry.affected, "pr_affected")) ||
					(entry.event === "merge_group" && entry.affected === "skipped"));
			const accepted = exits[index] === "0";
			assert.equal(accepted, expected, JSON.stringify(entry));
			const results = [
				entry.plan,
				entry.validation,
				entry.workspace,
				entry.affected,
			];
			// A failed or cancelled job never passes, attested or not.
			if (
				results.some((result) => result === "failure" || result === "cancelled")
			)
				assert.equal(accepted, false, JSON.stringify(entry));
			if (
				(entry.route !== "success" || entry.flag !== "true") &&
				(entry.plan !== "success" ||
					entry.validation !== "success" ||
					entry.workspace !== "success")
			)
				assert.equal(
					accepted,
					false,
					`skipped jobs require a successful attesting route: ${JSON.stringify(entry)}`,
				);
			if (
				accepted &&
				results.includes("skipped") &&
				entry.event === "pull_request"
			)
				acceptedSkips += 1;
		}
		// The table does reach the new case: skipped jobs accepted for an attestation.
		assert.ok(acceptedSkips > 0);
	});

	it("skips each of the gate's jobs for an attestation that names it, and nothing else", () => {
		for (const [block, id] of [[affected, "pr_affected"]] as const) {
			const condition = block.match(/^ {4}if: (.*)$/mu)?.[1] ?? "";
			assert.ok(
				condition.includes(
					`&& !(needs.route.result == 'success' && needs.route.outputs.attested == 'true' && contains(needs.route.outputs.attested-jobs, '"${id}"'))`,
				),
				id,
			);
			assert.ok(
				condition.endsWith(
					"&& needs.route.outputs.phase-reuse-green != 'true' }}",
				),
				id,
			);
		}
		for (const [block, id] of [
			[planner, "pr_gate_plan"],
			[validation, "pr_gate_validation"],
			[workspace, "workspace_tests"],
		] as const) {
			const condition = block.match(/^ {4}if: (.*)$/mu)?.[1] ?? "";
			assert.ok(
				condition.includes(
					`&& !(needs.route.result == 'success' && needs.route.outputs.attested == 'true' && contains(needs.route.outputs.attested-jobs, '"${id}"'))`,
				),
				id,
			);
			assert.ok(
				condition.includes(
					"&& !(needs.route.outputs.pr-fabric-green == 'true' && github.event_name == 'merge_group')",
				),
				id,
			);
			assert.ok(
				condition.endsWith(
					"&& needs.route.outputs.phase-reuse-green != 'true' }}",
				),
				id,
			);
		}
		const scriptsCondition =
			job("scripts-tests").match(/^ {4}if: (.*)$/mu)?.[1] ?? "";
		assert.ok(
			scriptsCondition.includes(
				"&& !(needs.route.result == 'success' && needs.route.outputs.attested == 'true' && contains(needs.route.outputs.attested-jobs, '\"scripts-tests\"')) && !(needs.route.outputs.pr-fabric-green == 'true' && github.event_name == 'merge_group')",
			),
		);
		assert.ok(
			scriptsCondition.includes(
				"&& !(needs.pr_gate_plan.result == 'success' && needs.pr_gate_plan.outputs.scripts_needed == 'false')",
			),
		);
		assert.ok(
			scriptsCondition.endsWith(
				"&& needs.route.outputs.phase-reuse-green != 'true' }}",
			),
		);
		for (const condition of [validation, workspace, job("scripts-tests")])
			assert.equal(
				condition.match(/attested-jobs/gu)?.length,
				1,
				"a skipped job names only itself",
			);
		// The gate still always runs, and reads the route job's own result.
		assert.match(gate, /ROUTE_RESULT: \$\{\{ needs\.route\.result \}\}/u);
		assert.match(
			gate,
			/ATTESTED: \$\{\{ needs\.route\.outputs\.attested \}\}/u,
		);
		assert.match(
			gate,
			/ATTESTED_JOBS: \$\{\{ needs\.route\.outputs\.attested-jobs \}\}/u,
		);
		assert.match(
			gate,
			/PR_FABRIC: \$\{\{ needs\.route\.outputs\.pr-fabric-green \}\}/u,
		);
	});

	it("accepts a skipped merge-group gate job only for a route job that succeeded and reported pr-fabric-green", () => {
		const script = shellForStep(
			gate,
			"Require successful validation and workspace tests",
		);
		const results = ["success", "skipped", "failure"];
		const routes = ["success", "failure", "skipped", ""];
		const flags = ["true", "false", "TRUE", ""];
		type Case = Readonly<{
			event: string;
			route: string;
			flag: string;
			validation: string;
			workspace: string;
			scripts: string;
			plan: string;
		}>;
		const cases: Case[] = [];
		for (const event of ["pull_request", "merge_group", "push"])
			for (const route of routes)
				for (const flag of flags)
					for (const validation of results)
						for (const workspace of results)
							for (const scripts of results)
								for (const plan of ["success", "skipped", "failure"])
									cases.push({
										event,
										route,
										flag,
										validation,
										workspace,
										scripts,
										plan,
									});
		const quote = (text: string) => `'${text}'`;
		const driver = [
			"gate() {",
			'  ( export EVENT_NAME="$1" ROUTE_RESULT="$2" PR_FABRIC="$3" VALIDATION_RESULT="$4"',
			'    export WORKSPACE_RESULT="$5" SCRIPTS_RESULT="$6" PLAN_RESULT="$7"',
			'    export AFFECTED_RESULT=$([ "$1" = pull_request ] && echo success || echo skipped)',
			"    export ATTESTED=false ATTESTED_JOBS=[] FORMAL_RESULT=success",
			"    export SMOKE_RESULT=skipped SMOKE_PLANNED=false",
			script,
			"  ) >/dev/null 2>&1",
			"  echo $?",
			"}",
			...cases.map(
				(entry) =>
					`gate ${[entry.event, entry.route, entry.flag, entry.validation, entry.workspace, entry.scripts, entry.plan].map(quote).join(" ")}`,
			),
		].join("\n");
		const directory = mkdtempSync(join(tmpdir(), "hobo-pr-fabric-gate-"));
		try {
			writeFileSync(join(directory, "table.sh"), driver);
			const run = spawnSync("bash", [join(directory, "table.sh")], {
				encoding: "utf8",
				maxBuffer: 64 * 1024 * 1024,
			});
			assert.equal(run.status, 0, run.stderr);
			const exits = run.stdout.trim().split("\n");
			assert.equal(exits.length, cases.length);
			let acceptedSkips = 0;
			for (const [index, entry] of cases.entries()) {
				const fabric =
					entry.event === "merge_group" &&
					entry.route === "success" &&
					entry.flag === "true";
				const passed = (result: string, byFabric: boolean) =>
					result === "success" || (result === "skipped" && byFabric);
				const expected =
					passed(entry.plan, fabric) &&
					passed(entry.validation, fabric) &&
					passed(entry.workspace, fabric) &&
					passed(entry.scripts, fabric) &&
					(entry.event === "pull_request" || entry.event === "merge_group");
				assert.equal(exits[index] === "0", expected, JSON.stringify(entry));
				if (
					fabric &&
					(entry.validation === "skipped" ||
						entry.workspace === "skipped" ||
						entry.scripts === "skipped") &&
					exits[index] === "0"
				)
					acceptedSkips += 1;
			}
			assert.ok(acceptedSkips > 0);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it("requires the merge group smoke whenever the classifier reused the group", () => {
		const script = shellForStep(
			gate,
			"Require successful validation and workspace tests",
		);
		type Case = Readonly<{
			event: string;
			route: string;
			fabric: string;
			planned: string;
			smoke: string;
		}>;
		const cases: Case[] = [];
		for (const event of ["pull_request", "merge_group"])
			for (const route of ["success", "failure", ""])
				for (const fabric of ["true", "false", ""])
					for (const planned of ["true", "false", ""])
						for (const smoke of [
							"success",
							"skipped",
							"failure",
							"cancelled",
							"",
						])
							cases.push({ event, route, fabric, planned, smoke });
		const quote = (text: string) => `'${text}'`;
		const driver = [
			"gate() {",
			'  ( export EVENT_NAME="$1" ROUTE_RESULT="$2" PR_FABRIC="$3" SMOKE_PLANNED="$4" SMOKE_RESULT="$5"',
			"    export PLAN_RESULT=success VALIDATION_RESULT=success WORKSPACE_RESULT=success",
			"    export SCRIPTS_RESULT=success FORMAL_RESULT=success ATTESTED=false ATTESTED_JOBS=[]",
			'    export AFFECTED_RESULT=$([ "$1" = pull_request ] && echo success || echo skipped)',
			script,
			"  ) >/dev/null 2>&1",
			"  echo $?",
			"}",
			...cases.map(
				(entry) =>
					`gate ${[entry.event, entry.route, entry.fabric, entry.planned, entry.smoke].map(quote).join(" ")}`,
			),
		].join("\n");
		const directory = mkdtempSync(join(tmpdir(), "hobo-smoke-gate-"));
		try {
			writeFileSync(join(directory, "table.sh"), driver);
			const run = spawnSync("bash", [join(directory, "table.sh")], {
				encoding: "utf8",
				maxBuffer: 64 * 1024 * 1024,
			});
			assert.equal(run.status, 0, run.stderr);
			const exits = run.stdout.trim().split("\n");
			assert.equal(exits.length, cases.length);
			let refusedSkips = 0;
			for (const [index, entry] of cases.entries()) {
				const owed =
					entry.event === "merge_group" &&
					entry.route === "success" &&
					entry.fabric === "true" &&
					entry.planned !== "false";
				const expected =
					entry.smoke === "success" || (entry.smoke === "skipped" && !owed);
				assert.equal(exits[index] === "0", expected, JSON.stringify(entry));
				if (owed && entry.smoke === "skipped") refusedSkips += 1;
			}
			assert.ok(refusedSkips > 0);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it("runs the smoke only for a merge group the classifier reused", () => {
		const smoke = job("merge-group-smoke");
		assert.match(smoke, /^ {4}name: Merge group smoke$/mu);
		assert.match(smoke, /^ {4}needs: \[route\]$/mu);
		assert.equal(
			smoke.match(/^ {4}if: (.*)$/mu)?.[1],
			"${{ !cancelled() && needs.route.result == 'success' && github.event_name == 'merge_group' && needs.route.outputs.pr-fabric-green == 'true' && needs.route.outputs.merge-group-smoke != 'false' }}",
		);
		assert.match(smoke, /^ {4}timeout-minutes: 15$/mu);
		assert.match(gate, /needs: \[[^\]]*merge-group-smoke\]/u);
		assert.match(
			gate,
			/SMOKE_RESULT: \$\{\{ needs\.merge-group-smoke\.result \}\}/u,
		);
		assert.match(
			gate,
			/SMOKE_PLANNED: \$\{\{ needs\.route\.outputs\.merge-group-smoke \}\}/u,
		);
	});

	it("builds and typechecks only the packages the group changes", () => {
		const script = shellForStep(
			job("merge-group-smoke"),
			"Build and typecheck the packages this group changes",
		);
		const base = "b".repeat(40);
		const directory = mkdtempSync(join(tmpdir(), "hobo-merge-group-smoke-"));
		try {
			const calls = join(directory, "calls");
			const stub = (name: string, body: string) =>
				writeFileSync(join(directory, name), `#!/bin/sh\n${body}\n`, {
					mode: 0o755,
				});
			const run = (parent: string, lanes: string) => {
				writeFileSync(calls, "");
				stub(
					"git",
					`case "$1" in rev-parse) echo ${parent} ;; diff) echo packages/x/src/a.ts ;; esac`,
				);
				stub("node", `cat >/dev/null\nprintf '%b' ${JSON.stringify(lanes)}`);
				stub("pnpm", `echo "pnpm $*" >> ${JSON.stringify(calls)}`);
				const child = spawnSync("bash", ["-c", script], {
					encoding: "utf8",
					env: {
						...process.env,
						PATH: `${directory}:${process.env.PATH ?? ""}`,
						RUNNER_TEMP: directory,
						MERGE_GROUP_BASE: base,
					},
				});
				return { status: child.status, calls: readFileSync(calls, "utf8") };
			};
			const built = run(
				base,
				"--filter=./packages/core/a\\n--filter=./packages/data/b\\n",
			);
			assert.equal(built.status, 0);
			assert.match(
				built.calls,
				/^pnpm exec turbo run build typecheck --filter=\.\/packages\/core\/a --filter=\.\/packages\/data\/b --continue=never /mu,
			);
			const inert = run(base, "");
			assert.deepEqual(inert, { status: 0, calls: "" });
			const widened = run(base, "--filter=*\\n");
			assert.notEqual(widened.status, 0);
			assert.equal(widened.calls, "");
			const moved = run("c".repeat(40), "--filter=./packages/core/a\\n");
			assert.notEqual(moved.status, 0);
			assert.equal(moved.calls, "");
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it("rejects a missing scope or an unreachable affected base", () => {
		const script = shellForStep(workspace, "Workspace tests");
		for (const [tests, base] of [
			["", ""],
			["unexpected", ""],
			["affected", ""],
			["affected", "not-a-commit"],
		]) {
			const run = spawnSync("bash", ["-c", script], {
				env: {
					...process.env,
					EVENT_NAME: "merge_group",
					MERGE_TESTS: tests,
					MERGE_BASE: base,
					SHARD: "0",
				},
			});
			assert.notEqual(run.status, 0, `${tests}/${base}`);
		}
	});

	it("fails the PR package lane if the impact planner fails", () => {
		const script = shellForStep(affected, "Affected package lanes");
		const directory = mkdtempSync(join(tmpdir(), "hobo-affected-plan-"));
		try {
			writeFileSync(
				join(directory, "git"),
				'#!/bin/sh\n[ "$1" != diff ] || echo packages/ci/core/src/x.ts\n',
				{ mode: 0o755 },
			);
			writeFileSync(join(directory, "node"), "#!/bin/sh\nexit 42\n", {
				mode: 0o755,
			});
			const run = spawnSync("bash", ["-c", script], {
				env: {
					...process.env,
					PATH: `${directory}:${process.env.PATH ?? ""}`,
					RUNNER_TEMP: directory,
					TURBO_SCM_BASE: "valid",
				},
			});
			assert.equal(run.status, 42);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it("pins the PR merge base before passing it between jobs", () => {
		const script = shellForStep(planner, "Resolve Turbo SCM base");
		const directory = mkdtempSync(join(tmpdir(), "hobo-pr-base-"));
		try {
			const sha = "a".repeat(40);
			const eventBase = "b".repeat(40);
			const output = join(directory, "output");
			const marker = join(directory, "injected");
			writeFileSync(
				join(directory, "git"),
				`#!/bin/sh\ncase "$1" in\n  cat-file) exit 0;;\n  merge-base) printf '%s' "$2" > "$CAPTURE"; printf '${sha}';;\n  *) exit 1;;\nesac\n`,
				{ mode: 0o755 },
			);
			const run = spawnSync("bash", ["-c", script], {
				env: {
					...process.env,
					PATH: `${directory}:${process.env.PATH ?? ""}`,
					PR_BASE_SHA: eventBase,
					GITHUB_OUTPUT: output,
					CAPTURE: join(directory, "base"),
				},
			});
			assert.equal(run.status, 0, String(run.stderr));
			assert.equal(readFileSync(output, "utf8"), `base=${sha}\n`);
			assert.equal(readFileSync(join(directory, "base"), "utf8"), eventBase);
			const invalid = spawnSync("bash", ["-c", script], {
				env: {
					...process.env,
					PATH: `${directory}:${process.env.PATH ?? ""}`,
					PR_BASE_SHA: `main$(touch ${marker})`,
					GITHUB_OUTPUT: output,
					CAPTURE: join(directory, "base"),
				},
			});
			assert.notEqual(invalid.status, 0);
			assert.equal(existsSync(marker), false);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it("refuses external workspace coverage without an explicit CI diff base", () => {
		for (const args of [
			["--external-workspace-tests"],
			["--external-workspace-tests", "--staged", "--base=HEAD"],
		]) {
			const run = spawnSync(process.execPath, [
				"--import",
				"tsx",
				"scripts/dev/run-relevant-checks.ts",
				...args,
			]);
			assert.equal(run.status, 2);
		}
	});

	it("builds @hobo/core and @hobo/data-cqrs before the bindles schema lane", () => {
		const pkg = readFileSync("package.json", "utf8");
		const marker = pkg.indexOf('"test:schema":');
		assert.ok(marker >= 0, "missing root test:schema script");
		const script = pkg.slice(marker, pkg.indexOf("\n", marker));
		const build = script.indexOf(
			"turbo run build --filter=@hobo/core --filter=@hobo/data-cqrs",
		);
		const bindles = script.indexOf("--filter @hobo/bindles run test:schema");
		assert.ok(build >= 0, "test:schema does not build core/data first");
		assert.ok(
			bindles > build,
			"bindles test:schema must run after the core/data build",
		);
	});

	it("prefers same-run validation and shard caches before older entries", () => {
		for (const block of [validation, workspace])
			assert.equal(
				block.match(
					/shared-run: \$\{\{ github\.event_name == 'merge_group' \}\}/gu,
				)?.length,
				2,
			);
		assert.match(affected, /preferred-job: pr_gate_validation/u);
		assert.match(
			cacheAction,
			/github\.run_id.*github\.run_attempt.*inputs\.preferred-job/u,
		);
		assert.match(cacheAction, /github\.job.*strategy\.job-index/u);
		assert.match(
			cacheAction,
			/steps\.shared-prerequisite\.outputs\.cache-hit != 'true'.*steps\.prerequisite\.outputs\.cache-hit != 'true'/u,
		);
		assert.match(
			cacheAction,
			/inputs\.preferred-job.*github\.sha.*github\.run_attempt/u,
		);
	});
});

describe("main S0 gate set", () => {
	it("gets the same step window on main as in the merge group", () => {
		// Same commands on the same runners: a window that passes a commit in
		// the merge queue and then times it out on main fails main, not the PR.
		assert.equal(
			stepTimeoutMinutes(job("main-gate"), "S0 gate set"),
			stepTimeoutMinutes(job("pr_gate_validation"), "S0 gate set"),
		);
	});
});

describe("merge-group S0 gate set scope", () => {
	const script = shellForStep(job("pr_gate_validation"), "S0 gate set");

	function runGate(scope: string): string[] {
		const directory = mkdtempSync(join(tmpdir(), "hobo-s0-"));
		try {
			const bin = join(directory, "bin");
			const log = join(directory, "calls.log");
			mkdirSync(bin);
			for (const tool of ["node", "pnpm"]) {
				const stub = join(bin, tool);
				writeFileSync(
					stub,
					`#!/usr/bin/env bash\nprintf '%s %s\\n' ${tool} "$*" >> "${log}"\ncase "$*" in *proven-tree.mts*) printf '%s\\n' "$PROVEN_OUT" ;; esac\n`,
				);
				spawnSync("chmod", ["+x", stub]);
			}
			const base = "a".repeat(40);
			const result = spawnSync("bash", ["-c", script], {
				cwd: directory,
				encoding: "utf8",
				env: {
					PATH: `${bin}:${process.env.PATH ?? ""}`,
					SCOPE: scope,
					BASE: base,
					TREE: "b".repeat(40),
					MERGE_GROUP_BASE: "c".repeat(40),
					PROVEN_OUT: base,
				},
			});
			assert.equal(result.status, 0, result.stderr);
			return readFileSync(log, "utf8").trim().split("\n");
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	}

	it("keeps the checked-out group head for a repo-wide check", () => {
		const calls = runGate("repo-wide");
		assert.equal(
			calls.some((call) => call.includes("proven-tree.mts")),
			false,
			calls.join("\n"),
		);
		assert.ok(calls.includes("pnpm run agent-plugin:build"), calls.join("\n"));
		assert.ok(calls.includes("pnpm run check:all"), calls.join("\n"));
	});

	it("diffs an affected check from the proven tree", () => {
		const calls = runGate("affected");
		assert.ok(
			calls.some((call) => call.includes("proven-tree.mts")),
			calls.join("\n"),
		);
		assert.ok(
			calls.some((call) => call.startsWith("pnpm agent:check -- --base=")),
			calls.join("\n"),
		);
	});
});

describe("DCO sign-off check", () => {
	const script = shellForStep(job("pr_gate_validation"), "DCO sign-off check");
	const author = { name: "Dana Contributor", email: "dana@example.com" };

	function repository() {
		const directory = mkdtempSync(join(tmpdir(), "hobo-dco-"));
		const env = {
			...process.env,
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_CONFIG_SYSTEM: "/dev/null",
			GIT_AUTHOR_NAME: author.name,
			GIT_AUTHOR_EMAIL: author.email,
			GIT_COMMITTER_NAME: author.name,
			GIT_COMMITTER_EMAIL: author.email,
		};
		const git = (...args: string[]): void => {
			const run = spawnSync("git", args, { cwd: directory, env });
			assert.equal(run.status, 0, `git ${args.join(" ")}: ${run.stderr}`);
		};
		git("init", "--quiet", "--initial-branch=main");
		git("commit", "--quiet", "--allow-empty", "-m", "base");
		git("update-ref", "refs/remotes/origin/main", "HEAD");
		git("checkout", "--quiet", "-b", "feature");
		return {
			directory,
			git,
			check: (base = "origin/main") =>
				spawnSync("bash", ["-c", script], {
					cwd: directory,
					env: { ...env, DCO_BASE: base },
					encoding: "utf8",
				}),
		};
	}

	it("checks the commits a contributor wrote and skips merge commits", () => {
		const repo = repository();
		try {
			repo.git("commit", "--quiet", "--allow-empty", "-s", "-m", "feature");
			repo.git("checkout", "--quiet", "-b", "side", "main");
			repo.git("commit", "--quiet", "--allow-empty", "-s", "-m", "side");
			repo.git("checkout", "--quiet", "feature");
			// What GitHub's update-branch and the PR merge ref produce: a merge
			// commit with no sign-off trailer.
			repo.git("merge", "--quiet", "--no-ff", "-m", "Merge side", "side");
			const signed = repo.check();
			assert.equal(signed.status, 0, `${signed.stdout}${signed.stderr}`);
			assert.match(
				signed.stdout,
				/All commits carry a matching DCO sign-off\./u,
			);

			repo.git("commit", "--quiet", "--allow-empty", "-m", "unsigned");
			const unsigned = repo.check();
			assert.equal(unsigned.status, 1);
			assert.match(
				unsigned.stdout,
				/::warning::missing or mismatched DCO sign-off on [0-9a-f]+ unsigned /u,
			);
			assert.match(unsigned.stdout, /^1 commit\(s\) without/mu);
		} finally {
			rmSync(repo.directory, { recursive: true, force: true });
		}
	});

	it("fails rather than passing when the commit range cannot be listed", () => {
		const repo = repository();
		try {
			repo.git("commit", "--quiet", "--allow-empty", "-m", "unsigned");
			const run = repo.check("origin/missing");
			assert.notEqual(run.status, 0);
			assert.doesNotMatch(run.stdout, /All commits carry/u);
		} finally {
			rmSync(repo.directory, { recursive: true, force: true });
		}
	});
});

describe("release required gate", () => {
	const release = readFileSync(".github/workflows/release-hobo.yml", "utf8");
	const lines = release.split("\n");
	const start = lines.indexOf("  release-pr-gate:");
	assert.ok(start >= 0, "missing job release-pr-gate");
	const rest = lines.slice(start + 1);
	const end = rest.findIndex((line) => /^  [A-Za-z0-9_-]+:$/u.test(line));
	const gate = rest.slice(0, end < 0 ? rest.length : end).join("\n");
	const script = shellForStep(gate, "Fail closed when release contract is red");

	it("uses the same attested() helper as the PR impact gate", () => {
		const helper = (text: string) => {
			const from = text.indexOf("attested() {");
			assert.ok(from >= 0);
			return text.slice(from, text.indexOf("\n}\n", from) + 2);
		};
		const prGate = shellForStep(
			job("pr-gate"),
			"Require successful validation and workspace tests",
		);
		assert.equal(helper(script), helper(prGate));
		assert.match(gate, /name: HoBo release PR gate \(required\)/u);
		assert.match(
			gate,
			/needs: \[route, release-contract, release-realize, release-pages-browser-wit-smoke\]/u,
		);
		assert.match(gate, /BROWSER_WIT_SMOKE_RESULT/u);
		assert.doesNotMatch(gate, /release-hobo-integration|INTEGRATION_RESULT/u);
	});

	it("accepts a skipped contract only for a route job that succeeded and attested it", () => {
		const results = ["success", "failure", "cancelled", "skipped", ""];
		const routes = ["success", "failure", "skipped", ""];
		const flags = ["true", "false", "TRUE", ""];
		const realizes = ["success", "failure", "skipped"];
		const browserWitSmokes = ["success", "failure", "skipped"];
		const lists = [
			'["release-contract"]',
			'["ci-guard","release-contract"]',
			'["ci-guard"]',
			'["release-contract-old"]',
			"[]",
			"",
		];
		const directory = mkdtempSync(join(tmpdir(), "hobo-release-gate-"));
		try {
			for (const contract of results)
				for (const route of routes)
					for (const flag of flags)
						for (const list of lists)
							for (const realize of realizes)
								for (const browserWitSmoke of browserWitSmokes) {
									const run = spawnSync("bash", ["-c", script], {
										env: {
											...process.env,
											CONTRACT_RESULT: contract,
											REALIZE_RESULT: realize,
											BROWSER_WIT_SMOKE_RESULT: browserWitSmoke,
											ROUTE_RESULT: route,
											ATTESTED: flag,
											ATTESTED_JOBS: list,
										},
									});
									const attested =
										route === "success" &&
										flag === "true" &&
										list.includes('"release-contract"');
									const expected =
										route === "success" &&
										realize === "success" &&
										browserWitSmoke === "success" &&
										(contract === "success" ||
											(contract === "skipped" && attested));
									const label = JSON.stringify({
										contract,
										route,
										flag,
										list,
										realize,
										browserWitSmoke,
									});
									assert.equal(run.status === 0, expected, label);
									if (contract === "failure" || contract === "cancelled")
										assert.notEqual(run.status, 0, label);
								}
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it("rejects a fully skipped release gate even for a draft", () => {
		const skipped = {
			EVENT_NAME: "pull_request",
			ROUTE_RESULT: "skipped",
			CONTRACT_RESULT: "skipped",
			REALIZE_RESULT: "skipped",
			BROWSER_WIT_SMOKE_RESULT: "skipped",
			ATTESTED: "",
			ATTESTED_JOBS: "",
		};
		const run = (draft: string, extra: Record<string, string> = {}) =>
			spawnSync("bash", ["-c", script], {
				encoding: "utf8",
				env: {
					...process.env,
					...skipped,
					PULL_REQUEST_DRAFT: draft,
					...extra,
				},
			});
		for (const draft of ["true", "false", ""]) {
			const rejected = run(draft);
			assert.notEqual(rejected.status, 0, draft);
			assert.match(rejected.stdout, /Runner routing did not succeed/u);
		}
		const failedRoute = run("true", { ROUTE_RESULT: "failure" });
		assert.notEqual(failedRoute.status, 0);
		assert.match(failedRoute.stdout, /Runner routing did not succeed/u);
		const mergeGroup = run("true", { EVENT_NAME: "merge_group" });
		assert.notEqual(mergeGroup.status, 0);
		assert.match(mergeGroup.stdout, /Runner routing did not succeed/u);
	});
});
