import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	COMPOSITE_STEP_UNSUPPORTED_KEYS,
	DEPS_LAYER_ACTION_USES,
	gateRelayIf,
	gateRelayRunsOn,
	LANE_BUCKET_FILE,
	lintActionsRepository,
	lintCompositeStepFields,
	relayIf,
	relayRunsOn,
	skipPropagationFindings,
} from "../checks/lint-actions.ts";
import { GIT_LOCATION_VARIABLES } from "../ci/local-attest.mts";
import { testRunner } from "./support/test-runner.ts";

const { describe, it } = await testRunner();

const ci = (...parts: string[]): string => ["HOBO", "CI", ...parts].join("_");

// Git sets GIT_DIR, GIT_INDEX_FILE and the like for the hooks it runs. These
// tests run from pre-commit too, and every git command they start (their own
// or a script's) must act on its own repository, never the one being committed.
for (const name of GIT_LOCATION_VARIABLES) delete process.env[name];

const lint = fileURLToPath(
	new URL("../checks/lint-actions.ts", import.meta.url),
);
const offline = {
	...process.env,
	HOBO_LINT_ACTIONS_SKIP_REMOTE_PIN_VERIFY: "1",
};
const osLinuxRequest = "os: linux";
const relayUses =
	"relayrunner/actions/.github/workflows/relay.yml@75ca5b9bd0fefa7ef9d4dcac71d8d25841d70edf";

function relayed({
	id = "build",
	needs = [],
	condition,
	request = osLinuxRequest,
	permissions = "    permissions: {}\n",
	uses = relayUses,
	body = "",
	steps = "      - run: echo ok\n",
}: {
	id?: string;
	needs?: readonly string[];
	condition?: string | undefined;
	request?: string;
	permissions?: string;
	uses?: string;
	body?: string;
	steps?: string | undefined;
} = {}): string {
	const relay = `relay-${id}`;
	const relayNeeds =
		needs.length > 0 ? `    needs: [${needs.join(", ")}]\n` : "";
	const relayCondition =
		condition === undefined ? "" : `    if: ${condition}\n`;
	const gate = /\balways\(\)/.test(condition ?? "");
	const jobIf = gate ? gateRelayIf(relay) : relayIf(relay);
	const runsOn = gate ? gateRelayRunsOn(relay) : relayRunsOn(relay);
	const requestLines = request
		.split("\n")
		.map((line) => `      ${line}\n`)
		.join("");
	const withBlock = request ? `    with:\n${requestLines}` : "";
	return `  ${relay}:\n${relayNeeds}${relayCondition}${permissions}    uses: ${uses}\n${withBlock}  ${id}:\n    needs: [${[relay, ...needs].join(", ")}]\n    if: ${jobIf}\n    runs-on: ${runsOn}\n${body}    steps:\n${steps}`;
}

async function lintFixture(
	path: readonly string[],
	text: string,
): Promise<number> {
	const root = mkdtempSync(join(tmpdir(), "hobo-actions-lint-"));
	const saved = process.env.HOBO_LINT_ACTIONS_SKIP_REMOTE_PIN_VERIFY;
	try {
		const file = join(root, ...path);
		mkdirSync(join(file, ".."), { recursive: true });
		writeFileSync(file, text);
		process.env.HOBO_LINT_ACTIONS_SKIP_REMOTE_PIN_VERIFY = "1";
		return (await lintActionsRepository(root)).exitCode;
	} catch {
		return 1;
	} finally {
		if (saved === undefined)
			delete process.env.HOBO_LINT_ACTIONS_SKIP_REMOTE_PIN_VERIFY;
		else process.env.HOBO_LINT_ACTIONS_SKIP_REMOTE_PIN_VERIFY = saved;
		rmSync(root, { recursive: true, force: true });
	}
}

function lintFile(file: string, text: string): Promise<number> {
	return lintFixture([".github", "workflows", file], text);
}

function lintJobs(jobs: string): Promise<number> {
	return lintFile(
		"pricing-ci.yml",
		`name: fixture\non:\n  push:\njobs:\n${jobs}`,
	);
}

function lintAction(text: string): Promise<number> {
	return lintFixture([".github", "actions", "fixture", "action.yml"], text);
}

const routeSteps =
	"      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1\n        with:\n          persist-credentials: false\n      - id: route\n        uses: ./.github/actions/route-runner\n";
const routeJob = relayed({ id: "route", steps: routeSteps });
const routedBuild = relayed({
	needs: ["route"],
	condition: "${{ !cancelled() && needs.route.result == 'success' }}",
});

describe("Actions runner policy", () => {
	it("accepts a job routed through its pinned relay", async () => {
		assert.equal(await lintJobs(relayed()), 0);
		assert.equal(await lintJobs(relayed({ request: "" })), 0);
		assert.notEqual(
			await lintJobs(relayed({ request: "github: ubuntu-latest" })),
			0,
		);
		const bucket = (request: string) =>
			lintFile(
				LANE_BUCKET_FILE,
				`name: fixture\non: workflow_call\njobs:\n${relayed({ id: "lane", request })}`,
			);
		assert.equal(await bucket(""), 0);
		assert.equal(await bucket("os: linux"), 0);
		assert.equal(
			await lintJobs(
				`${routeJob}${relayed({
					needs: ["route"],
					condition: "${{ !cancelled() && needs.route.result == 'success' }}",
				})}`,
			),
			0,
		);
	});

	it("rejects a job that runs on anything but its relay's runner", async () => {
		const valid = relayed();
		for (const runsOn of [
			"ubuntu-latest",
			"hobo",
			"${{ needs.relay-other.outputs.runner }}",
			"${{ needs.route.outputs.runner }}",
			"${{ needs.relay-build.result == 'success' && needs.relay-build.outputs.runner || 'ubuntu-24.04' }}",
		])
			assert.notEqual(
				await lintJobs(
					valid.replace(
						`    runs-on: ${relayRunsOn("relay-build")}\n`,
						`    runs-on: ${runsOn}\n`,
					),
				),
				0,
				runsOn,
			);
	});

	it("rejects a job that runs on anything but its relay's success", async () => {
		const valid = relayed();
		for (const condition of [
			"    if: ${{ !cancelled() && needs.relay-build.result != 'skipped' }}\n",
			"    if: ${{ always() }}\n",
			"    if: ${{ needs.relay-build.result == 'success' }}\n",
			"    if: ${{ !cancelled() && needs.relay-other.result == 'success' }}\n",
			"",
		])
			assert.notEqual(
				await lintJobs(
					valid.replace(`    if: ${relayIf("relay-build")}\n`, condition),
				),
				0,
				condition,
			);
	});

	it("rejects a job without its relay, or that does not need it first", async () => {
		const valid = relayed();
		const job = valid.slice(valid.indexOf("  build:\n"));
		assert.notEqual(await lintJobs(job), 0);
		assert.notEqual(
			await lintJobs(
				`${relayed({ id: "other" })}${job.replaceAll("relay-build", "relay-other")}`,
			),
			0,
		);
		const withRoute = `${routeJob}${routedBuild}`;
		assert.notEqual(
			await lintJobs(
				withRoute.replace(
					"    needs: [relay-build, route]\n",
					"    needs: [route, relay-build]\n",
				),
			),
			0,
		);
		assert.notEqual(
			await lintJobs(
				`${relayed()}  build:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n`,
			),
			0,
		);
	});

	it("keeps an always-running gate running, on a hosted fallback, when its relay fails", async () => {
		const gate = relayed({
			id: "pr-gate",
			needs: ["build"],
			condition: "${{ always() }}",
		});
		assert.equal(await lintJobs(`${relayed()}${gate}`), 0);
		assert.notEqual(
			await lintJobs(
				`${relayed()}${gate
					.replace(gateRelayIf("relay-pr-gate"), relayIf("relay-pr-gate"))
					.replace(
						gateRelayRunsOn("relay-pr-gate"),
						relayRunsOn("relay-pr-gate"),
					)}`,
			),
			0,
		);
		assert.notEqual(
			await lintJobs(
				`${relayed()}${gate.replace(gateRelayRunsOn("relay-pr-gate"), relayRunsOn("relay-pr-gate"))}`,
			),
			0,
		);
		const plain = relayed();
		assert.notEqual(
			await lintJobs(
				plain
					.replace(relayIf("relay-build"), gateRelayIf("relay-build"))
					.replace(relayRunsOn("relay-build"), gateRelayRunsOn("relay-build")),
			),
			0,
		);
	});

	it("rejects a relay that routes no job, or whose needs differ from its job's", async () => {
		const ghost = relayed({ id: "ghost" });
		assert.notEqual(
			await lintJobs(
				`${relayed()}${ghost.slice(0, ghost.indexOf("  ghost:\n"))}`,
			),
			0,
		);
		const withRoute = `${routeJob}${routedBuild}`;
		assert.equal(await lintJobs(withRoute), 0);
		assert.notEqual(
			await lintJobs(withRoute.replace("    needs: [route]\n", "")),
			0,
		);
		assert.notEqual(
			await lintJobs(
				withRoute.replace(
					"    needs: [relay-build, route]\n",
					"    needs: [relay-build]\n",
				),
			),
			0,
		);
	});

	it("rejects a relay after other jobs that a skipped ancestor would skip", async () => {
		const after = (condition: string | undefined) =>
			lintJobs(`${routeJob}${relayed({ needs: ["route"], condition })}`);
		assert.notEqual(await after(undefined), 0);
		assert.notEqual(await after("needs.route.outputs.groups != ''"), 0);
		assert.equal(
			await after(
				"${{ !cancelled() && needs.route.result == 'success' && needs.route.outputs.groups != '' }}",
			),
			0,
		);
	});

	it("requires independent hosted reporting after validation", async () => {
		const header = "name: Fabric\non: push\njobs:\n";
		const report =
			"  required-checks:\n    needs: [validate, validate-direct, validate-retry, validate-parts, stack-top]\n    if: ${{ always() }}\n    runs-on: ubuntu-latest\n    env:\n      RESULTS: ${{ needs.validate.result }} ${{ needs.validate-direct.result }} ${{ needs.validate-retry.result }} ${{ needs.validate-parts.result }} ${{ needs.stack-top.result }}\n    steps:\n      - run: echo ok\n";
		const lint = (body: string) => lintFile("hobo-ci.yml", header + body);
		assert.equal(await lint(report), 0);
		assert.notEqual(await lint(report.replace("ubuntu-latest", "boat")), 0);
		assert.notEqual(await lint(report.replace("validate, ", "")), 0);
		assert.notEqual(
			await lint(
				relayed({ id: "required-checks", condition: "${{ always() }}" }),
			),
			0,
		);
	});

	it("rejects a relay that asks for more than one runner choice", async () => {
		for (const request of [
			`${osLinuxRequest}\ncelesto: celesto-standard`,
			"blacksmith: blacksmith-2vcpu-ubuntu-2404\ngithub: ubuntu-latest",
			"os: linux\nlabels: hobo",
			"os: windows",
			"github: ubuntu-24.04",
			"github: ubuntu-26.04",
			"labels: hobo-trunk",
		])
			assert.notEqual(await lintJobs(relayed({ request })), 0, request);
	});

	it("limits GitHub-hosted requests to the exact allowlisted workflow and relay", async () => {
		const lintCi = (jobs: string) =>
			lintFile("hobo-ci.yml", `name: fixture\non:\n  push:\njobs:\n${jobs}`);
		assert.notEqual(await lintCi(relayed({ id: "validate", request: "" })), 0);
		assert.equal(
			await lintCi(
				relayed({
					id: "validate",
					request: osLinuxRequest + "\ngithub: ubuntu-latest",
				}),
			),
			0,
		);
		assert.notEqual(
			await lintCi(
				relayed({ id: "validate", request: "github: ubuntu-latest" }),
			),
			0,
		);
		const heavy = {
			id: "validate-parts",
			request: "os: linux\ncpus: 4\ngithub: ubuntu-latest",
		};
		assert.equal(await lintCi(relayed(heavy)), 0);
		assert.notEqual(await lintCi(relayed({ ...heavy, id: "validate" })), 0);
		for (const extra of ["8", "'4'", "4\nlabels: hobo"]) {
			assert.notEqual(
				await lintCi(
					relayed({ ...heavy, request: `os: linux\ncpus: ${extra}` }),
				),
				0,
			);
		}
		for (const [file, id] of [
			["cd-site.yml", "candidate"],
			["runner-cache-prewarm.yml", "hosted-store"],
		] as const) {
			const hosted = relayed({ id, request: "github: ubuntu-latest" });
			const fixture = `name: fixture\non:\n  push:\njobs:\n${hosted}`;
			assert.equal(await lintFile(file, fixture), 0);
			assert.notEqual(await lintFile("pricing-ci.yml", fixture), 0);
			assert.notEqual(await lintFile(file, fixture.replaceAll(id, "other")), 0);
		}
	});

	it("rejects a relay that is not the pinned RelayRunner workflow", async () => {
		for (const uses of [
			"relayrunner/actions/.github/workflows/relay.yml@main",
			"relayrunner/actions/.github/workflows/relay.yml@v1",
			"relayrunner/actions/.github/workflows/relay.yml@75ca5b9b",
			"someone/actions/.github/workflows/relay.yml@75ca5b9bd0fefa7ef9d4dcac71d8d25841d70edf",
			"relayrunner/actions/.github/workflows/other.yml@75ca5b9bd0fefa7ef9d4dcac71d8d25841d70edf",
			"./.github/workflows/relay.yml",
		])
			assert.notEqual(await lintJobs(relayed({ uses })), 0, uses);
	});

	it("rejects a relay that holds or omits its empty permissions", async () => {
		for (const permissions of [
			"    permissions:\n      contents: read\n",
			"    permissions:\n      id-token: write\n",
			"    permissions: read-all\n",
			"",
		])
			assert.notEqual(await lintJobs(relayed({ permissions })), 0, permissions);
	});

	it("rejects fleet state passed to a workflow", async () => {
		const job = (body: string, steps?: string) =>
			lintJobs(relayed({ body, steps }));
		assert.equal(await job(""), 0);
		assert.notEqual(
			await job(
				"",
				`      - run: echo \${{ vars.${ci("FLEET", "ROUTES")} }}\n`,
			),
			0,
		);
		assert.notEqual(
			await job(`    env:\n      ${ci("FLEET", "ROUTES")}: "1"\n`),
			0,
		);
		const uses = (input: string) =>
			job(
				"",
				`      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1\n        with:\n          clean: false\n      - uses: ./.github/actions/route-runner\n        with:\n          ${input}: hobo\n`,
			);
		assert.equal(await uses("route"), 0);
		assert.notEqual(await uses("fleet-routes"), 0);
		for (const input of [
			"local-runner",
			"trunk-runner",
			"max-wait-seconds",
			"max-queued",
			"reuse-merge-queue",
			"box-runner",
		])
			assert.notEqual(await uses(input), 0, input);
		assert.notEqual(
			await lintAction(
				"name: fixture\ninputs:\n  fleet-routes:\n    required: false\nruns:\n  using: composite\n  steps:\n    - shell: bash\n      run: echo ok\n",
			),
			0,
		);
		assert.equal(
			await lintAction(
				"name: fixture\ninputs:\n  mode:\n    required: false\nruns:\n  using: composite\n  steps:\n    - shell: bash\n      run: echo ok\n",
			),
			0,
		);
	});

	it("rejects every routing variable and routing name ADR-0181 retires", async () => {
		const job = (body: string, steps?: string) =>
			lintJobs(relayed({ body, steps }));
		for (const name of [
			"HOBO_CI_TRUNK_RUNNER",
			"HOBO_CI_ROUTE",
			ci("LOCAL", "RUNNER"),
			"HOBO_CI_BOX_RUNNER",
			"HOBO_CI_MAIN_REUSE_MERGE_QUEUE",
			"HOBO_CI_TURBO_API",
			"HOBO_CI_ANYTHING",
		])
			assert.notEqual(
				await job("", `      - run: echo \${{ vars.${name} }}\n`),
				0,
				name,
			);
		for (const name of [
			"HOBO_CI_ROUTE",
			"HOBO_CI_ROUTE_MAX_WAIT_SECONDS",
			"HOBO_CI_ROUTE_MAX_QUEUED",
			"HOBO_CI_TRUNK_RUNNER",
			ci("LOCAL", "RUNNER"),
			"HOBO_CI_INCLUDE_OWN_RUN",
			"HOBO_CI_ATTESTED",
			"HOBO_CI_FLEET_VERDICT_MODE",
			"HOBO_CI_FLEET_REPORTER_ID",
			"HOBO_CI_FLEET_EXTERNAL_POOLS_JSON",
			"HOBO_CI_FLEET_REPORTERS_JSON",
			ci("FLEET", "CAPACITY", "VOLATILITY", "MB"),
			"HOBO_CI_TRUNK_HEADROOM_FLEET_DEFER_MS",
			"HOBO_CI_WORKER_SLOTS",
			"HOBO_CI_WORKER_TRUNK_SLOTS",
			"HOBO_CI_WORKER_TRUNK_LEND",
			"HOBO_CI_WORKER_PR_CAP_WITH_TRUNK",
			"HOBO_CI_WORKER_MERGE_GROUP_LEASES",
			"HOBO_CI_JOB_ADMISSION",
			"MAIN_WORKSPACE_PARALLEL_CAP",
			"HOBO_CI_BOX_RUNNER",
			"HOBO_CI_MAIN_REUSE_MERGE_QUEUE",
		])
			assert.notEqual(await job(`    env:\n      ${name}: "1"\n`), 0, name);
		for (const name of ["HOBO_CI_WORKER_IMAGE", "HOBO_CI_DEPS_LAYER"])
			assert.equal(await job(`    env:\n      ${name}: "1"\n`), 0, name);
		assert.notEqual(
			await lintAction(
				"name: fixture\nruns:\n  using: composite\n  steps:\n    - shell: bash\n      env:\n        HOBO_CI_ROUTE: ${{ inputs.mode }}\n      run: echo ok\n",
			),
			0,
		);
	});

	it("rejects a routing variable in an installable template, but not onboarding's relay placeholder", async () => {
		const lintTemplate = (text: string) =>
			lintFixture(
				[
					"packages",
					"internal",
					"providers",
					"ci",
					"gh-actions",
					"templates",
					"fixture.yml",
				],
				text,
			);
		assert.equal(
			await lintTemplate(
				"env:\n  HOBO_CI_RELAY_URL: ${{ vars.HOBO_CI_RELAY_URL }}\n",
			),
			0,
		);
		assert.notEqual(
			await lintTemplate(
				`jobs:\n  smoke:\n    runs-on: \${{ vars.HOBO_CI_TRUNK_RUNNER }}\n`,
			),
			0,
		);
	});

	it("passes on this repository's own workflows", async () => {
		// Offline: whether a pinned action commit exists is `pnpm run actions:lint`'s
		// question; the shape of the workflows is this one's.
		const run = spawnSync(
			process.execPath,
			["--experimental-strip-types", lint],
			{
				cwd: fileURLToPath(new URL("../..", import.meta.url)),
				encoding: "utf8",
				env: offline,
			},
		);
		assert.equal(run.status, 0, run.stderr);
	});

	const skipFor = (id: string) =>
		`!(needs.route.result == 'success' && needs.route.outputs.attested == 'true' && contains(needs.route.outputs.attested-jobs, '"${id}"'))`;
	const attestingRoute = (sparse: string) =>
		relayed({
			id: "route",
			condition:
				"${{ github.event_name != 'pull_request' || github.event.pull_request.draft == false }}",
			body: "    outputs:\n      attested: ${{ steps.route.outputs.attested }}\n      attested-jobs: ${{ steps.route.outputs.attested-jobs }}\n",
			steps: `      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1\n        with:\n          persist-credentials: false\n          sparse-checkout: |\n            .github/actions/route-runner\n${sparse}      - id: route\n        uses: ./.github/actions/route-runner\n`,
		});
	const verifierFiles =
		"            scripts/ci/attestation.mts\n            scripts/ci/verify-attestation.mts\n";
	const skippable = (id: string, condition: string, needs = ["route"]) =>
		relayed({
			id,
			needs,
			condition: `\${{ !cancelled() && github.event_name == 'pull_request' && ${condition} }}`,
		});

	it("lets a signed local run skip a covered job through its relay, by its own id", async () => {
		for (const id of ["ci-guard", "secret-scan", "pr_gate_validation"])
			assert.equal(
				await lintJobs(
					`${attestingRoute(verifierFiles)}${skippable(id, skipFor(id))}`,
				),
				0,
				id,
			);
	});

	it("rejects skipping a job that is not covered, or by another job's id, or by a looser condition", async () => {
		for (const id of [
			"ci-runner-image",
			"ci-deps-image",
			"dev-cold-loop-gate",
			"build",
		])
			assert.notEqual(
				await lintJobs(
					`${attestingRoute(verifierFiles)}${skippable(id, skipFor(id))}`,
				),
				0,
				id,
			);
		for (const condition of [
			"!(needs.route.outputs.attested == 'true' && contains(needs.route.outputs.attested-jobs, '\"ci-guard\"'))",
			skipFor("secret-scan"),
			`${skipFor("ci-guard")} && ${skipFor("secret-scan")}`,
			"needs.route.outputs.attested != 'true'",
			"!contains(needs.route.outputs.attested-jobs, 'ci-guard')",
			`(${skipFor("ci-guard")} || needs.route.outputs.attested == 'true')`,
		])
			assert.notEqual(
				await lintJobs(
					`${attestingRoute(verifierFiles)}${skippable("ci-guard", condition)}`,
				),
				0,
				condition,
			);
		assert.notEqual(
			await lintJobs(
				`${attestingRoute(verifierFiles)}${relayed({ id: "other" })}${skippable("ci-guard", skipFor("ci-guard"), ["other"])}`,
			),
			0,
		);
	});

	it("rejects a route job that reports an attestation without checking the verifier out", async () => {
		assert.equal(await lintJobs(attestingRoute(verifierFiles)), 0);
		assert.notEqual(await lintJobs(attestingRoute("")), 0);
		assert.notEqual(
			await lintJobs(
				attestingRoute("            scripts/ci/attestation.mts\n"),
			),
			0,
		);
	});

	it("makes a gate that waits on a covered job decide with the shared helper, unchanged", async () => {
		const helper = [
			"attested() {",
			'  [ "${ROUTE_RESULT:-}" = "success" ] || return 1',
			'  [ "${ATTESTED:-}" = "true" ] || return 1',
			'  case "${ATTESTED_JOBS:-}" in',
			'    *"\\"$1\\""*) return 0 ;;',
			"  esac",
			"  return 1",
			"}",
		];
		const environment = [
			"ROUTE_RESULT: ${{ needs.route.result }}",
			"ATTESTED: ${{ needs.route.outputs.attested }}",
			"ATTESTED_JOBS: ${{ needs.route.outputs.attested-jobs }}",
		];
		const gate = (
			needs: readonly string[],
			env: readonly string[] = environment,
			script: readonly string[] = helper,
		) =>
			`${attestingRoute(verifierFiles)}${relayed({
				id: "release-pr-gate",
				needs,
				condition: "${{ always() }}",
				steps: `      - env:\n${env.map((entry) => `          ${entry}\n`).join("")}        run: |\n${script.map((entry) => `          ${entry}\n`).join("")}          attested ci-guard\n`,
			})}`;
		const covered = ["route", "ci-guard"];
		assert.equal(await lintJobs(gate(covered)), 0);
		for (const index of environment.keys())
			assert.notEqual(
				await lintJobs(
					gate(
						covered,
						environment.filter((_entry, at) => at !== index),
					),
				),
				0,
				environment[index],
			);
		for (const index of helper.keys())
			assert.notEqual(
				await lintJobs(
					gate(
						covered,
						environment,
						helper.filter((_entry, at) => at !== index),
					),
				),
				0,
				helper[index],
			);
		assert.notEqual(
			await lintJobs(
				gate(
					covered,
					environment,
					helper.map((entry) => entry.replace('"success"', '"skipped"')),
				),
			),
			0,
		);
		assert.notEqual(await lintJobs(gate(["ci-guard"])), 0);
		const blind = (needs: readonly string[]) =>
			`${attestingRoute(verifierFiles)}${relayed({
				id: "release-pr-gate",
				needs,
				condition: "${{ always() }}",
			})}`;
		assert.notEqual(await lintJobs(blind(covered)), 0);
		assert.equal(await lintJobs(blind(["route"])), 0);
	});

	it("makes a job reuse the deps layer through the deps-layer action, never inline steps", async () => {
		const depsJob = (steps: string) =>
			lintJobs(
				relayed({
					steps: `      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1\n        with:\n          clean: false\n${steps}`,
				}),
			);
		assert.equal(
			await depsJob(
				`      - uses: ${DEPS_LAYER_ACTION_USES}\n        with:\n          mode: release\n`,
			),
			0,
		);
		assert.notEqual(
			await depsJob(
				"      - name: Link deps layer\n        run: node --experimental-strip-types scripts/ci/deps-layer.mts link\n",
			),
			0,
		);
		assert.notEqual(
			await depsJob(
				"      - name: Link deps layer or install\n        run: |\n          node --experimental-strip-types scripts/ci/deps-layer.mts link || pnpm install\n",
			),
			0,
		);
	});

	it("keeps the deps-layer action's two modes the sequences its callers ran inline", async () => {
		const action = readFileSync(
			new URL("../../.github/actions/deps-layer/action.yml", import.meta.url),
			"utf8",
		);
		assert.equal(await lintAction(action), 0);
		const step = (name: string) => {
			const at = action.indexOf(`    - name: ${name}\n`);
			assert.ok(at > 0, name);
			const next = action.indexOf("\n    - ", at + 1);
			return action.slice(at, next === -1 ? undefined : next);
		};
		const release = step("Link deps layer or install");
		assert.match(release, /if: inputs\.mode == 'release'/);
		assert.match(release, /deps-layer\.mts check --require; then/);
		assert.match(
			release,
			/pnpm install --frozen-lockfile --config\.confirmModulesPurge=false/,
		);
		assert.match(step("Check deps layer match"), /id: deps-layer\n/);
		assert.match(
			step("Verify deps layer sibling links"),
			/if: inputs\.mode == 'lane' && steps\.deps-layer\.outputs\.match == 'true'/,
		);
		assert.match(
			step("Install dependencies"),
			/if: inputs\.mode == 'lane' && \(steps\.deps-layer\.outputs\.match != 'true' \|\| inputs\.force-install == 'true'\)\n.*scripts\/ci\/pnpm-install\.mts --frozen-lockfile --config\.confirmModulesPurge=false/s,
		);
	});

	it("rejects unsupported keys on composite action steps", async () => {
		assert.deepEqual(
			[...COMPOSITE_STEP_UNSUPPORTED_KEYS],
			[
				"timeout-minutes",
				"runs-on",
				"needs",
				"strategy",
				"concurrency",
				"services",
				"container",
				"permissions",
				"outputs",
			],
		);
		const composite = (steps: string) =>
			`name: fixture\nruns:\n  using: composite\n  steps:\n${steps}`;
		const step = (body: string) =>
			composite(`    - shell: bash\n${body}      run: echo ok\n`);
		const errorsFor = (text: string) => {
			const errors: string[] = [];
			lintCompositeStepFields(errors, "actions/fixture/action.yml", text);
			return errors;
		};
		const allowed = errorsFor(
			[
				"name: fixture",
				"outputs:",
				"  result:",
				"    description: step result",
				"    value: ${{ steps.main.outputs.value }}",
				"runs:",
				"  using: composite",
				"  steps:",
				"    - id: main",
				"      if: steps.deps.outputs.match != 'true'",
				"      shell: bash",
				"      working-directory: scripts",
				"      continue-on-error: true",
				"      env:",
				"        FOO: bar",
				"      run: echo ok",
				"    - uses: ./local",
				"      with:",
				"        timeout-minutes: '1'",
				"",
			].join("\n"),
		);
		assert.deepEqual(allowed, []);
		assert.deepEqual(
			errorsFor(
				"name: fixture\nruns:\n  using: node20\n  main: index.js\n  steps:\n    - timeout-minutes: 8\n      run: echo ok\n",
			),
			[],
		);
		for (const key of COMPOSITE_STEP_UNSUPPORTED_KEYS) {
			const errors = errorsFor(step(`      ${key}: 1\n`));
			assert.equal(errors.length, 1, key);
			assert.match(
				errors[0] ?? "",
				new RegExp(
					`^actions/fixture/action\\.yml:[0-9]+: composite step 1 must not set ${key}`,
				),
				key,
			);
			assert.notEqual(await lintAction(step(`      ${key}: 1\n`)), 0, key);
		}
		const later = errorsFor(
			composite(
				"    - shell: bash\n      run: echo ok\n    - shell: bash\n      runs-on: hobo\n      run: echo no\n",
			),
		);
		assert.equal(later.length, 1);
		assert.match(later[0] ?? "", /composite step 2 must not set runs-on/);
		assert.equal(
			await lintAction(
				step("      env:\n        FOO: bar\n      continue-on-error: true\n"),
			),
			0,
		);
	});

	it("exits 0 when deps materialize outputs are missing after a non-zero status", async () => {
		const action = readFileSync(
			fileURLToPath(
				new URL(
					"../../.github/actions/ci-deps-recovery/action.yml",
					import.meta.url,
				),
			),
			"utf8",
		);
		assert.equal(action.includes("timeout-minutes:"), false);
		assert.match(action, /HOBO_CI_DEPS_MATERIALIZE_BUDGET_MS/);
		assert.match(action, /cap_sec=1140/);
		const commandAt = action.indexOf(
			"scripts/ci/materialize-ghcr-deps-layer.mts",
		);
		const header = "      run: |\n";
		const runAt = action.lastIndexOf(header, commandAt);
		const nextStep = action.indexOf("\n    - name:", commandAt);
		assert.ok(commandAt > 0 && runAt > 0 && nextStep > commandAt);
		const script = `${action
			.slice(runAt + header.length, nextStep)
			.split("\n")
			.map((line) => line.slice(8))
			.join("\n")
			.trim()}\n`;
		const runWrapper = (input: {
			readonly nodeStatus: number;
			readonly nodeOutput?: string;
			readonly timeoutStatus?: number;
			readonly githubOutput?: string | null;
			readonly warmStore?: boolean;
		}) => {
			const root = mkdtempSync(join(tmpdir(), "hobo-deps-wrap-"));
			try {
				const timeout = join(root, "timeout");
				const node = join(root, "node");
				writeFileSync(
					timeout,
					input.timeoutStatus === undefined
						? '#!/bin/sh\nshift\nexec "$@"\n'
						: `#!/bin/sh\nexit ${input.timeoutStatus}\n`,
				);
				writeFileSync(
					node,
					'#!/bin/sh\nif [ "${4:-}" = "--check-warm-store" ]; then printf \'%s\\n\' "${FAKE_WARM_STORE:-false}"; exit 0; fi\nif [ -n "${FAKE_NODE_OUTPUT:-}" ]; then printf \'%s\\n\' "$FAKE_NODE_OUTPUT" >> "$GITHUB_OUTPUT"; fi\nexit "${FAKE_NODE_STATUS:-0}"\n',
				);
				chmodSync(timeout, 0o755);
				chmodSync(node, 0o755);
				const outputPath = join(root, "github-output");
				const env: NodeJS.ProcessEnv = {
					...process.env,
					PATH: `${root}${delimiter}${process.env.PATH ?? ""}`,
					FAKE_NODE_STATUS: String(input.nodeStatus),
					FAKE_NODE_OUTPUT: input.nodeOutput ?? "",
					FAKE_WARM_STORE: String(input.warmStore === true),
				};
				delete env.GITHUB_OUTPUT;
				if (input.githubOutput !== null && input.githubOutput !== undefined) {
					writeFileSync(outputPath, input.githubOutput);
					env.GITHUB_OUTPUT = outputPath;
				}
				const result = spawnSync("bash", ["-c", script], {
					env,
					encoding: "utf8",
				});
				return {
					status: result.status,
					stdout: result.stdout,
					stderr: result.stderr,
					output:
						input.githubOutput === null || input.githubOutput === undefined
							? ""
							: readFileSync(outputPath, "utf8"),
				};
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		};
		const missing = runWrapper({ nodeStatus: 7, githubOutput: "" });
		assert.equal(missing.status, 0, `${missing.stdout}${missing.stderr}`);
		assert.match(missing.output, /^materialized=false\n/u);
		assert.match(missing.output, /^source=failed$/mu);
		assert.match(missing.output, /^install=false$/mu);
		const timedOut = runWrapper({
			nodeStatus: 0,
			timeoutStatus: 124,
			githubOutput: "",
		});
		assert.equal(timedOut.status, 0, `${timedOut.stdout}${timedOut.stderr}`);
		assert.match(
			timedOut.stdout,
			/::warning title=hobo-ci-deps-materialize-timeout::/,
		);
		assert.match(timedOut.output, /^install=false$/mu);
		const timedOutWarm = runWrapper({
			nodeStatus: 0,
			timeoutStatus: 124,
			githubOutput: "",
			warmStore: true,
		});
		assert.equal(timedOutWarm.status, 0);
		assert.match(timedOutWarm.output, /^install=true$/mu);
		const partialWarm = runWrapper({
			nodeStatus: 0,
			timeoutStatus: 124,
			githubOutput: "materialized=true\n",
			warmStore: true,
		});
		assert.equal(partialWarm.status, 0);
		assert.match(
			partialWarm.output,
			/materialized=false\nsource=failed\ninstall=true\n$/u,
		);
		const unset = runWrapper({ nodeStatus: 1, githubOutput: null });
		assert.equal(unset.status, 0, `${unset.stdout}${unset.stderr}`);
		const decided = runWrapper({
			nodeStatus: 9,
			githubOutput: "materialized=true\nsource=local\ninstall=false\n",
			nodeOutput: "",
		});
		assert.equal(decided.status, 9);
		assert.equal(
			decided.output,
			"materialized=true\nsource=local\ninstall=false\n",
		);
		const succeeded = runWrapper({
			nodeStatus: 0,
			githubOutput: "",
			nodeOutput: "materialized=true\ninstall=false",
		});
		assert.equal(succeeded.status, 0);
		assert.equal(succeeded.output, "materialized=true\ninstall=false\n");
	});

	it("reports every job the workflow from before the skip-propagation fix leaves to GitHub's implicit success()", () => {
		assert.deepEqual(
			skipPropagationFindings(
				"hobo-ci.yml",
				readFileSync(
					new URL("./fixtures/skip-propagation-hobo-ci.yml", import.meta.url),
					"utf8",
				),
			),
			[
				"hobo-ci.yml: relay-validate reads needs.stack-top.outputs without needs.stack-top.result; a skipped stack-top has empty outputs",
				"hobo-ci.yml: relay-validate-parts needs validate, which can be skipped; its if must use !cancelled() or always() and check each result, or GitHub skips it with them",
				"hobo-ci.yml: relay-validate-parts reads needs.validate.outputs without needs.validate.result; a skipped validate has empty outputs",
				"hobo-ci.yml: validate-direct reads needs.validation-probe.outputs without needs.validation-probe.result; a skipped validation-probe has empty outputs",
				"hobo-ci.yml: validate-retry reads needs.validation-probe.outputs without needs.validation-probe.result; a skipped validation-probe has empty outputs",
				"hobo-ci.yml: validate-retry reads needs.direct-probe.outputs without needs.direct-probe.result; a skipped direct-probe has empty outputs",
				"hobo-ci.yml: validate-retry reads needs.stack-top.outputs without needs.stack-top.result; a skipped stack-top has empty outputs",
				"hobo-ci.yml: gate required-checks must run if always() and read every needs.<job>.result (missing stack-top)",
			],
		);
	});

	it("passes on this repository's own workflows, with its pinned actions verified", async () => {
		const result = spawnSync(
			process.execPath,
			["--experimental-strip-types", lint],
			{
				cwd: fileURLToPath(new URL("../..", import.meta.url)),
				encoding: "utf8",
			},
		);
		assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
	});
});
