import assert from "node:assert/strict";
import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { asList, asObject, asText } from "../ci/attestation.mts";
import { workflowDocument } from "../lib/workflow-job-steps.mts";
import { withFields } from "./support/json-overlay.ts";

const PROVEN_NONE =
	"reuse=false\nreuse-run=\nproven-base=\nproven-tree=\nproven-run=\nproven-pr=\nsmoke=false\n";

it("the current gate records successful PR evidence and consumes it from a trusted base", () => {
	const workflow = workflowDocument(
		readFileSync(".github/workflows/hobo-ci.yml", "utf8"),
	);
	const gate = asObject(asObject(workflow.jobs)?.validate);
	const permissions = asObject(gate?.permissions);
	assert.equal(permissions?.actions, "read");
	assert.equal(permissions?.["pull-requests"], "read");
	const steps = asList(gate?.steps)?.map(asObject) ?? [];
	const install = steps.findIndex(
		(step) => step?.name === "Install dependencies",
	);
	const layer = steps.findIndex(
		(step) => step?.uses === "$/.github/actions/deps-layer",
	);
	assert.ok(layer >= 0 && layer < install);
	assert.equal(
		steps[layer]?.if,
		"steps.distribute.outputs.groups == '' && github.event_name != 'push' && runner.environment == 'self-hosted'",
	);
	assert.equal(
		steps[install]?.if,
		"steps.distribute.outputs.groups == '' && github.event_name != 'push' && runner.environment == 'github-hosted'",
	);
	assert.match(
		asText(steps[install]?.run) ?? "",
		/pnpm-install\.mts --frozen-lockfile/u,
	);
	const verifiedPluginScope =
		"${{ steps.scope.outcome == 'success' && steps.scope.outputs.plugin-only == 'true' }}";
	assert.equal(
		asObject(steps[install]?.env)?.HOBO_CI_PLUGIN_DEPENDENCIES_ONLY,
		verifiedPluginScope,
	);
	assert.equal(
		asObject(steps[layer]?.env)?.HOBO_CI_PLUGIN_DEPENDENCIES_ONLY,
		verifiedPluginScope,
	);
	const store = steps.find(
		(step) => step?.name === "Restore hosted pnpm store",
	);
	assert.equal(store?.uses, "$/.github/actions/pnpm-store");
	assert.equal(asObject(store?.with)?.compact, "true");
	assert.match(asText(store?.if) ?? "", /github\.event_name != 'push'/u);
	assert.match(
		asText(store?.if) ?? "",
		/runner\.environment == 'github-hosted'/u,
	);
	assert.match(
		asText(store?.if) ?? "",
		/head\.repo\.full_name == github\.repository/u,
	);
	const restore = steps.find(
		(step) => step?.name === "Restore Turbo task results",
	);
	const save = steps.find(
		(step) => step?.name === "Save new Turbo task results",
	);
	assert.equal(
		asObject(restore?.with)?.["archive-platform"],
		"${{ format('fabric-{0}-{1}', runner.os, runner.arch) }}",
	);
	assert.equal(
		asObject(save?.with)?.["archive-platform"],
		asObject(restore?.with)?.["archive-platform"],
	);
	const lookup = steps.find((step) => step?.id === "pr-tree");
	const compare = steps.find((step) => step?.id === "group-tree");
	const preflight = steps.find(
		(step) => step?.uses === "$/.github/actions/ci-runner-preflight",
	);
	const scope = steps.find((step) => step?.id === "scope");
	assert.ok(lookup && scope && preflight && restore && store);
	assert.ok(steps.indexOf(compare) < steps.indexOf(lookup));
	assert.ok(steps.indexOf(lookup) < steps.indexOf(preflight));
	const distribute = steps.find((s) => s?.id === "distribute");
	assert.ok(distribute);
	assert.ok(steps.indexOf(scope) < steps.indexOf(distribute));
	assert.equal(
		distribute.if,
		"github.job == 'validate' && github.event_name != 'push' && (steps.pr-tree.outputs.proven-lanes == '' || (steps.scope.outcome == 'success' && steps.scope.outputs.redistribute == 'true'))",
	);
	assert.ok(steps.indexOf(scope) < steps.indexOf(restore));
	assert.ok(steps.indexOf(scope) < steps.indexOf(store));
	assert.equal(asObject(store.with)?.["plugin-only"], verifiedPluginScope);
	assert.equal(
		asObject(steps.find((s) => s?.id === "check")?.env)
			?.HOBO_CI_VERIFIED_IMPACT,
		"${{ steps.scope.outcome == 'success' && steps.scope.outputs.verified-impact == 'true' }}",
	);
	assert.equal(preflight.if, "github.event_name != 'pull_request'");
	assert.equal(asObject(preflight.with)?.tools, "betterleaks");
	assert.ok(steps.indexOf(preflight) < steps.indexOf(scope));
	const prTools = steps.find(
		(step) => step?.uses === preflight.uses && step !== preflight,
	);
	const binding = steps.find(
		(step) => step?.name === "Check the planning runner binding",
	);
	assert.ok(prTools && binding);
	assert.equal(
		binding.if,
		"github.event_name == 'pull_request' && steps.distribute.outputs.groups != '' && runner.environment == 'self-hosted'",
	);
	assert.equal(
		binding.run,
		"bash .github/actions/ci-runner-preflight/runner-binding.sh",
	);
	assert.ok(steps.indexOf(distribute) < steps.indexOf(binding));
	assert.ok(steps.indexOf(distribute) < steps.indexOf(prTools));
	assert.ok(steps.indexOf(prTools) < steps.indexOf(restore));
	assert.equal(
		prTools.if,
		"github.event_name == 'pull_request' && steps.distribute.outputs.groups == ''",
	);
	assert.equal(asObject(prTools.with)?.tools, "all");
	const preflightAction = workflowDocument(
		readFileSync(".github/actions/ci-runner-preflight/action.yml", "utf8"),
	);
	const toolchain = asList(asObject(preflightAction.runs)?.steps)
		?.map(asObject)
		.find((step) => step?.name === "Toolchain for a GitHub-hosted machine");
	assert.equal(
		asObject(toolchain?.env)?.HOBO_CI_JOB_TOOLS,
		"${{ inputs.tools }}",
	);
	const compareShell = asText(compare?.run);
	assert.ok(compareShell);
	const dir = mkdtempSync(join(tmpdir(), "hobo-compare-group-tree-"));
	try {
		const head = spawnSync("git", ["rev-parse", "HEAD"], {
			encoding: "utf8",
		}).stdout.trim();
		for (const [base, expected] of [
			[head, "unchanged=true\n"],
			["f".repeat(40), ""],
		]) {
			const output = join(dir, "output");
			writeFileSync(output, "");
			const result: SpawnSyncReturns<string> = spawnSync(
				"bash",
				["-c", compareShell],
				{
					encoding: "utf8",
					env: {
						...process.env,
						MERGE_GROUP_BASE_SHA: base,
						GITHUB_OUTPUT: output,
					},
				},
			);
			assert.equal(result.status, 0, result.stderr);
			assert.equal(readFileSync(output, "utf8"), expected);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	assert.equal(
		lookup?.if,
		"github.job == 'validate' && github.event_name == 'merge_group' && steps.group-tree.outputs.unchanged != 'true'",
	);
	assert.match(
		asText(lookup?.run) ?? "",
		/git merge-base refs\/remotes\/origin\/main "\$BASE_SHA"/u,
	);
	assert.match(asText(lookup?.run) ?? "", /git archive "\$trusted_base"/u);
	const check = steps.find((step) => step?.id === "check");
	assert.equal(
		asText(check?.run),
		"mise run --skip-tools --output interleave ci:verify",
	);
	for (const key of [
		"RUNNER_ENVIRONMENT",
		"PROVEN_PR_BASE",
		"PROVEN_PR_TREE",
		"PROVEN_LANE_CHECKPOINT",
	]) {
		const value = asText(asObject(steps[install]?.env)?.[key]);
		assert.ok(value);
		assert.equal(asObject(steps[layer]?.env)?.[key], value);
		const output = new Map([
			["PROVEN_PR_BASE", "proven-base"],
			["PROVEN_PR_TREE", "proven-tree"],
			["PROVEN_LANE_CHECKPOINT", "partial-checkpoint"],
		]).get(key);
		assert.ok(!value.includes("needs.validate.outputs"));
		assert.equal(
			asObject(check?.env)?.[key],
			output
				? value.replace(
						"|| ''",
						`|| (github.job == 'validate-parts' && needs.validate.outputs.${output}) || ''`,
					)
				: value,
		);
	}
	const command = readFileSync("scripts/ci/workflow.mts", "utf8");
	assert.match(
		command,
		/"\.\/lane-checkpoints\.mts", import\.meta\.url\)\),\s*"verify"/u,
	);
	assert.match(command, /--parallel-workspace/u);
	assert.match(command, /process\.env\.MERGE_GROUP_BASE_SHA/u);
	assert.doesNotMatch(
		command,
		/STATE_MACHINE_(?:SKILLS_OUT|PLAN)|--coalesce-state-machines/u,
	);
	const record = steps.find((step) => step?.id === "tested");
	assert.match(asText(record?.if) ?? "", /steps\.check\.outcome == 'success'/u);
	assert.match(
		asText(record?.if) ?? "",
		/github\.event\.pull_request\.head\.repo\.full_name == github\.repository/u,
	);
	assert.match(asText(record?.run) ?? "", /git rev-parse HEAD\^2/u);
	assert.match(asText(record?.run) ?? "", /lane-checkpoints\.mts record/u);
	assert.match(
		asText(record?.run) ?? "",
		/pr-fabric-tested-\$\{GITHUB_SHA\}-\$\{tree\}/u,
	);
	const upload = steps.find(
		(step) =>
			step?.name === "Upload the successfully tested PR tree" &&
			asText(step?.uses)?.startsWith("actions/upload-artifact@"),
	);
	assert.match(
		asText(upload?.if) ?? "",
		/steps\.tested\.outcome == 'success'/u,
	);
	assert.equal(
		asObject(upload?.with)?.name,
		"${{ steps.tested.outputs.name }}",
	);
	const checkpoint = steps.find(
		(step) => step?.name === "Upload verified lane checkpoint evidence",
	);
	assert.equal(
		asObject(checkpoint?.with)?.name,
		"${{ steps.tested.outputs.checkpoint }}",
	);
	assert.match(
		asText(checkpoint?.if) ?? "",
		/steps\.tested\.outcome == 'success'/u,
	);
});

describe("base-controlled attestation verification", () => {
	for (const workflow of ["hobo-ci.yml", "release-hobo.yml"]) {
		it(`${workflow} loads the route action and verifier from the event base`, () => {
			const doc = workflowDocument(
				readFileSync(
					workflow === "hobo-ci.yml"
						? "scripts/test/fixtures/legacy-hobo-fabric.yml"
						: `.github/workflows/${workflow}`,
					"utf8",
				),
			);
			const route = asObject(asObject(doc.jobs)?.route);
			const steps = asList(route?.steps)?.map(asObject) ?? [];
			const checkout = steps.find(
				(step) => asObject(step?.with)?.path === ".ci-trusted",
			);
			assert.ok(checkout);
			assert.match(
				asText(checkout.uses) ?? "",
				/^actions\/checkout@[a-f0-9]{40}$/u,
			);
			const options = asObject(checkout.with);
			assert.equal(options?.ref, "${{ steps.routing-base.outputs.sha }}");
			assert.equal(options?.["persist-credentials"], false);
			const sparse = asText(options?.["sparse-checkout"]) ?? "";
			for (const path of [
				".github/actions/route-runner",
				".hobo/ci.json",
				"scripts/ci/attestation.mts",
				"scripts/ci/verify-attestation.mts",
			])
				assert.ok(sparse.split(/\s+/u).includes(path), path);
			const routeStep = steps.find((step) => step?.id === "route");
			assert.equal(
				routeStep?.uses,
				"./.ci-trusted/.github/actions/route-runner",
			);
		});
	}

	for (const workflow of [
		"pricing-ci.yml",
		"aws-emulator.yml",
		"cloudflare-workerd.yml",
		"cloudflare-container.yml",
		"release-ts-autocode.yml",
	]) {
		it(`${workflow} runs no route job and leaves runner choice to its relay jobs`, () => {
			const text = readFileSync(
				workflow === "hobo-ci.yml"
					? "scripts/test/fixtures/legacy-hobo-fabric.yml"
					: `.github/workflows/${workflow}`,
				"utf8",
			);
			const jobs = asObject(workflowDocument(text).jobs) ?? {};
			assert.equal(jobs.route, undefined);
			assert.doesNotMatch(text, /route-runner|needs\.route\./u);
			const relays = Object.keys(jobs).filter((id) => id.startsWith("relay-"));
			assert.ok(relays.length > 0);
			for (const relay of relays) {
				const job = asObject(jobs[relay.slice("relay-".length)]);
				assert.ok(job, relay);
				assert.equal(
					job["runs-on"],
					`\${{ needs.${relay}.outputs.runner }}`,
					relay,
				);
			}
		});
	}

	it("exposes the merge-group PR Fabric reuse answer from the trusted base only (hobo-ci.yml)", () => {
		const doc = workflowDocument(
			readFileSync("scripts/test/fixtures/legacy-hobo-fabric.yml", "utf8"),
		);
		const route = asObject(asObject(doc.jobs)?.route);
		const steps = asList(route?.steps)?.map(asObject) ?? [];
		const checkout = steps.find(
			(step) => asObject(step?.with)?.path === ".ci-trusted",
		);
		const sparse = asText(asObject(checkout?.with)?.["sparse-checkout"]) ?? "";
		const listed = sparse.split(/\s+/u);
		const pending = ["scripts/ci/pr-fabric-reuse.mts"];
		const seen = new Set<string>();
		for (let path = pending.pop(); path !== undefined; path = pending.pop()) {
			if (seen.has(path)) continue;
			seen.add(path);
			for (const match of readFileSync(path, "utf8").matchAll(
				/from "(\.\.?\/[^"]+)"/gu,
			))
				pending.push(join(dirname(path), match[1] ?? ""));
		}
		assert.ok(seen.size > 3);
		for (const path of [
			...seen,
			"pnpm-workspace.yaml",
			"**/package.json",
			".hobo/ci.json",
		])
			assert.ok(
				listed.includes(path),
				`the trusted base checkout must hold ${path}`,
			);
		assert.equal(
			asObject(route?.outputs)?.["pr-fabric-green"],
			"${{ steps.route.outputs.pr-fabric-green }}",
		);
		assert.equal(
			asObject(route?.outputs)?.["merge-group-smoke"],
			"${{ steps.route.outputs.merge-group-smoke }}",
		);
	});

	it("refuses a missing or invalid event base instead of trusting the candidate", () => {
		const dir = mkdtempSync(join(tmpdir(), "hobo-routing-base-"));
		try {
			for (const workflow of ["hobo-ci.yml", "release-hobo.yml"]) {
				const doc = workflowDocument(
					readFileSync(
						workflow === "hobo-ci.yml"
							? "scripts/test/fixtures/legacy-hobo-fabric.yml"
							: `.github/workflows/${workflow}`,
						"utf8",
					),
				);
				const steps =
					asList(asObject(asObject(doc.jobs)?.route)?.steps)?.map(asObject) ??
					[];
				const step = steps.find((value) => value?.id === "routing-base");
				const shell = asText(step?.run);
				assert.ok(shell);
				for (const [event, pr, merge, expected] of [
					["pull_request", "a".repeat(40), "", "a".repeat(40)],
					["merge_group", "", "b".repeat(40), "b".repeat(40)],
					["push", "", "", "c".repeat(40)],
					["pull_request", "", "", ""],
					["merge_group", "", "", ""],
					["pull_request", "bad", "", ""],
				] as const) {
					const output = join(dir, "output");
					writeFileSync(output, "");
					const child: SpawnSyncReturns<string> = spawnSync(
						"bash",
						["-c", shell],
						{
							cwd: dir,
							encoding: "utf8",
							env: {
								PATH: process.env.PATH ?? "",
								GITHUB_EVENT_NAME: event,
								PR_BASE_SHA: pr,
								MERGE_BASE_SHA: merge,
								GITHUB_SHA: "c".repeat(40),
								GITHUB_OUTPUT: output,
							},
						},
					);
					if (expected) {
						assert.equal(child.status, 0, workflow);
						assert.equal(readFileSync(output, "utf8"), `sha=${expected}\n`);
					} else {
						assert.notEqual(child.status, 0, workflow);
						assert.equal(readFileSync(output, "utf8"), "");
					}
				}
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("leaves no runner-selection step in the route action", () => {
		const action = workflowDocument(
			readFileSync(".github/actions/route-runner/action.yml", "utf8"),
		);
		const steps = asList(asObject(action.runs)?.steps)?.map(asObject) ?? [];
		assert.equal(
			steps.some((step) => step?.id === "route"),
			false,
		);
		const inputs = asObject(action.inputs) ?? {};
		assert.equal(inputs.route, undefined);
		assert.equal(inputs["include-own-run"], undefined);
		const outputs = asObject(action.outputs) ?? {};
		for (const output of ["runner", "tier", "shard_runner", "box_runner"])
			assert.equal(outputs[output], undefined, output);
	});

	for (const workflow of ["hobo-ci.yml", "release-hobo.yml"]) {
		it(`${workflow} runs its route job on the runner its relay job chose`, () => {
			const doc = workflowDocument(
				readFileSync(
					workflow === "hobo-ci.yml"
						? "scripts/test/fixtures/legacy-hobo-fabric.yml"
						: `.github/workflows/${workflow}`,
					"utf8",
				),
			);
			const route = asObject(asObject(doc.jobs)?.route);
			assert.deepEqual(asList(route?.needs), ["relay-route"]);
			assert.equal(
				route?.["runs-on"],
				"${{ needs.relay-route.outputs.runner }}",
			);
			assert.equal(
				route?.if,
				"${{ !cancelled() && needs.relay-route.result == 'success' }}",
			);
			assert.equal(asObject(doc.jobs)?.["mq-route-surface"], undefined);
			const steps = asList(route?.steps)?.map(asObject) ?? [];
			const routeStep = steps.find((step) => step?.id === "route");
			const withBlock = asObject(routeStep?.with);
			assert.equal(withBlock?.route, undefined);
			assert.equal(withBlock?.["include-own-run"], undefined);
			assert.equal(
				steps.some((step) => step?.id === "trusted-route"),
				false,
			);
		});
	}

	it("plans checks from one full-history checkout in the validation job", () => {
		const doc = workflowDocument(
			readFileSync(".github/workflows/hobo-ci.yml", "utf8"),
		);
		const validation = asObject(asObject(doc.jobs)?.validate);
		const steps = asList(validation?.steps)?.map(asObject) ?? [];
		const checkouts = steps.filter((step) =>
			asText(step?.uses)?.startsWith("actions/checkout@"),
		);
		assert.equal(checkouts.length, 1);
		const checkout = asObject(checkouts[0]?.with);
		assert.equal(checkout?.["fetch-depth"], 0);
		assert.equal(checkout?.["sparse-checkout"], undefined);
		assert.equal(
			asObject(checkouts[0]?.env)?.GIT_CONFIG_KEY_0,
			"checkout.workers",
		);
		assert.equal(asObject(checkouts[0]?.env)?.GIT_CONFIG_VALUE_0, "0");
		assert.ok(steps.some((step) => asText(step?.run)?.endsWith(" ci:verify")));
	});

	it("decides PR Fabric reuse beside the checked-out base action, never from the candidate's copy", () => {
		const workspace = mkdtempSync(join(tmpdir(), "hobo-pr-fabric-route-"));
		try {
			const action = workflowDocument(
				readFileSync(".github/actions/route-runner/action.yml", "utf8"),
			);
			const steps = asList(asObject(action.runs)?.steps)?.map(asObject) ?? [];
			const shell = asText(steps.find((step) => step?.id === "pr-fabric")?.run);
			assert.ok(shell);
			const actionDir = join(
				workspace,
				".ci-trusted",
				".github",
				"actions",
				"route-runner",
			);
			const trustedCi = join(workspace, ".ci-trusted", "scripts", "ci");
			const candidateCi = join(workspace, "scripts", "ci");
			mkdirSync(actionDir, { recursive: true });
			mkdirSync(trustedCi, { recursive: true });
			mkdirSync(candidateCi, { recursive: true });
			copyFileSync(
				"scripts/ci/pr-fabric-reuse.mts",
				join(trustedCi, "pr-fabric-reuse.mts"),
			);
			for (const name of [
				"runner-routing.mts",
				"merge-group-classifier.mts",
				"affected-lanes.mts",
			])
				copyFileSync(`scripts/ci/${name}`, join(trustedCi, name));
			mkdirSync(join(workspace, ".ci-trusted", "scripts", "lib"));
			copyFileSync(
				"scripts/lib/workspace-packages.mts",
				join(
					workspace,
					".ci-trusted",
					"scripts",
					"lib",
					"workspace-packages.mts",
				),
			);
			const marker = join(workspace, "candidate-ran");
			writeFileSync(
				join(candidateCi, "pr-fabric-reuse.mts"),
				`import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "yes");`,
			);
			mkdirSync(join(workspace, ".ci-trusted", ".hobo"), { recursive: true });
			mkdirSync(join(workspace, ".hobo"), { recursive: true });
			const policy = JSON.parse(readFileSync(".hobo/ci.json", "utf8"));
			const trustedPolicy = (enabled: boolean) =>
				JSON.stringify(
					withFields(policy, {
						runnerRouting: {
							...policy.runnerRouting,
							mergeGroup: { reusePrFabric: enabled, minPoolHealth: "healthy" },
						},
					}),
				);
			writeFileSync(
				join(workspace, ".ci-trusted", ".hobo", "ci.json"),
				trustedPolicy(false),
			);
			writeFileSync(join(workspace, ".hobo", "ci.json"), trustedPolicy(true));
			const output = join(workspace, "output");
			const run = () => {
				writeFileSync(output, "");
				const child = spawnSync("bash", ["-c", shell], {
					cwd: workspace,
					encoding: "utf8",
					env: {
						PATH: process.env.PATH ?? "",
						GITHUB_ACTION_PATH: actionDir,
						GITHUB_OUTPUT: output,
						GITHUB_EVENT_NAME: "merge_group",
						GITHUB_REF: `refs/heads/gh-readonly-queue/main/pr-12-${"b".repeat(40)}`,
						BASE_SHA: "b".repeat(40),
						HEAD_SHA: "d".repeat(40),
						GITHUB_REPOSITORY: "Hobo-Labs/HoBo",
					},
				});
				return {
					status: child.status,
					stdout: child.stdout + child.stderr,
					output: readFileSync(output, "utf8"),
				};
			};
			const policyOff = run();
			assert.equal(policyOff.status, 0, policyOff.stdout);
			assert.match(
				policyOff.stdout,
				/runnerRouting\.mergeGroup\.reusePrFabric is false/u,
			);
			assert.equal(policyOff.output, PROVEN_NONE);
			assert.equal(existsSync(marker), false);
			writeFileSync(
				join(workspace, ".ci-trusted", ".hobo", "ci.json"),
				trustedPolicy(true),
			);
			const unreadRuns = run();
			assert.equal(unreadRuns.status, 0, unreadRuns.stdout);
			assert.match(
				unreadRuns.stdout,
				/the workflow's pull-request runs could not be read/u,
			);
			assert.equal(unreadRuns.output, PROVEN_NONE);
			assert.equal(existsSync(marker), false);
			rmSync(join(trustedCi, "pr-fabric-reuse.mts"));
			const missing = run();
			assert.equal(missing.status, 0, missing.stdout);
			assert.match(
				missing.stdout,
				/this workflow does not reuse pull-request Fabric runs/u,
			);
			assert.equal(existsSync(marker), false);
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it("runs merge-group test jobs on their own relay runner without a second route ask", () => {
		const jobsOf = (path: string) =>
			asObject(workflowDocument(readFileSync(path, "utf8")).jobs);
		const fabric = jobsOf("scripts/test/fixtures/legacy-hobo-fabric.yml");
		const bucket = jobsOf(".github/workflows/lane-bucket.yml");
		for (const [id, job] of [
			["route", asObject(fabric?.route)],
			["lane", asObject(bucket?.lane)],
		] as const) {
			const steps = asList(job?.steps)?.map(asObject) ?? [];
			assert.ok(steps.length > 0, id);
			assert.equal(
				steps.some((step) => step?.id === "shard-route"),
				false,
				id,
			);
		}
		assert.equal(
			asObject(fabric?.lanes)?.uses,
			"./.github/workflows/lane-bucket.yml",
		);
		assert.equal(
			asObject(bucket?.lane)?.["runs-on"],
			"${{ needs.relay-lane.outputs.runner }}",
		);
	});

	it("executes the verifier beside the checked-out base action, never the tested copy", () => {
		const workspace = mkdtempSync(join(tmpdir(), "hobo-trusted-route-"));
		try {
			const action = workflowDocument(
				readFileSync(".github/actions/route-runner/action.yml", "utf8"),
			);
			const shell = asText(
				asObject(asList(asObject(action.runs)?.steps)?.[0])?.run,
			);
			assert.ok(shell);
			const actionDir = join(
				workspace,
				".ci-trusted",
				".github",
				"actions",
				"route-runner",
			);
			const trustedDir = join(workspace, ".ci-trusted", "scripts", "ci");
			const testedDir = join(workspace, "scripts", "ci");
			mkdirSync(actionDir, { recursive: true });
			mkdirSync(trustedDir, { recursive: true });
			mkdirSync(testedDir, { recursive: true });
			const marker = join(workspace, "verifier-cwd");
			const program = (value: string) =>
				`import { appendFileSync, writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, process.cwd()); appendFileSync(process.env.GITHUB_OUTPUT, "attested=${value}\\nattested-jobs=[]\\n");`;
			writeFileSync(join(testedDir, "verify-attestation.mts"), program("true"));
			writeFileSync(
				join(trustedDir, "verify-attestation.mts"),
				program("false"),
			);
			const output = join(workspace, "output");
			const run = () => {
				writeFileSync(output, "");
				const child = spawnSync("bash", ["-c", shell], {
					cwd: workspace,
					encoding: "utf8",
					env: {
						...process.env,
						GITHUB_ACTION_PATH: actionDir,
						GITHUB_OUTPUT: output,
					},
				});
				assert.equal(child.status, 0, child.stderr);
				return readFileSync(output, "utf8");
			};
			assert.equal(run(), "attested=false\nattested-jobs=[]\n");
			assert.equal(readFileSync(marker, "utf8"), workspace);
			rmSync(join(trustedDir, "verify-attestation.mts"));
			assert.equal(run(), "attested=false\nattested-jobs=[]\n");
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});
});
