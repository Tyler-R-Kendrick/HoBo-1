import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished, test } from "vitest";
import { lintActionsRepository } from "../scripts/checks/lint-actions.ts";

const template = await readFile(
	new URL(
		"../packages/providers/ci/gh-actions/templates/hobo-ci-smoke.yml",
		import.meta.url,
	),
	"utf8",
);
const enabled = "hobo-ci-acceptance.yml";

async function fixture(
	workflows: Record<string, string> = {},
	disabled: Record<string, string> = {},
) {
	const root = await mkdtemp(join(tmpdir(), "hobo-actions-policy-"));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	await mkdir(join(root, ".github/workflows"), { recursive: true });
	for (const [name, text] of Object.entries(workflows))
		await writeFile(join(root, ".github/workflows", name), text);
	if (Object.keys(disabled).length > 0) {
		await mkdir(join(root, ".github/workflows-disabled"), {
			recursive: true,
		});
		for (const [name, text] of Object.entries(disabled))
			await writeFile(join(root, ".github/workflows-disabled", name), text);
	}
	return root;
}
async function lint(root: string) {
	const previous = process.env.HOBO_LINT_ACTIONS_SKIP_REMOTE_PIN_VERIFY;
	process.env.HOBO_LINT_ACTIONS_SKIP_REMOTE_PIN_VERIFY = "1";
	try {
		const result = await lintActionsRepository(root);
		return {
			status: result.exitCode,
			stdout: result.stdout,
			stderr: result.stderr,
		};
	} finally {
		if (previous === undefined)
			delete process.env.HOBO_LINT_ACTIONS_SKIP_REMOTE_PIN_VERIFY;
		else process.env.HOBO_LINT_ACTIONS_SKIP_REMOTE_PIN_VERIFY = previous;
	}
}

test("trunk gates run the CI fabric contract while the standalone guard is PR-only", async () => {
	const workflow = await readFile(
		new URL("../.github/workflows/hobo-ci.yml", import.meta.url),
		"utf8",
	);
	const lines = workflow.split("\n");
	const jobText = (job: string) => {
		const start = lines.indexOf(`  ${job}:`);
		assert.notEqual(start, -1, `${job} exists`);
		const end = lines.findIndex(
			(line, index) => index > start && /^ {2}[A-Za-z0-9_-]+:$/u.test(line),
		);
		return lines.slice(start, end === -1 ? lines.length : end).join("\n");
	};

	for (const job of ["main-gate", "pr_gate_validation"]) {
		const text = jobText(job);
		assert.match(
			text,
			/- name: CI runner image contract \(manifest\)\n(?:[ \t]+if: [^\n]+\n)?[ \t]+run: node --import tsx --test scripts\/test\/ci-runner-image-contract\.test\.ts/u,
			`${job} runs the runner image contract`,
		);
		assert.match(
			text,
			/- name: Assert CI fabric contract\n(?:[ \t]+if: [^\n]+\n)?[ \t]+run: node --import tsx tools\/ci-guard\/bin\/assert-ci-contract\.ts/u,
			`${job} asserts the CI fabric contract`,
		);
	}
	assert.match(
		jobText("pr_gate_validation"),
		/- name: CI runner image contract \(manifest\)\n[ \t]+if: github\.event_name == 'merge_group'/u,
	);
	assert.match(
		jobText("pr_gate_validation"),
		/- name: Assert CI fabric contract\n[ \t]+if: github\.event_name == 'merge_group'/u,
	);
	// Pull requests only, and skipped there only for a signed local run the
	// route job verified as covering this job by id.
	assert.ok(
		jobText("ci-guard")
			.split("\n")
			.includes(
				"    if: ${{ !cancelled() && needs.relay-ci-guard.result != 'skipped' }}",
			),
	);
	assert.ok(
		jobText("relay-ci-guard")
			.split("\n")
			.includes(
				"    if: ${{ !cancelled() && (needs.route.result == 'success' || needs.route.result == 'failure') && github.event_name == 'pull_request' && !(needs.route.result == 'success' && needs.route.outputs.attested == 'true' && contains(needs.route.outputs.attested-jobs, '\"ci-guard\"')) }}",
			),
	);
});

function fabricJobBlock(workflow: string, job: string): string {
	const lines = workflow.split("\n");
	const start = lines.indexOf(`  ${job}:`);
	assert.notEqual(start, -1, `missing job ${job}`);
	const rest = lines.slice(start + 1);
	const end = rest.findIndex((line) => /^ {2}[A-Za-z0-9_-]+:$/u.test(line));
	return lines
		.slice(start, end < 0 ? lines.length : start + 1 + end)
		.join("\n");
}

function hostedPlaywrightPreflightWithInputs(withBlock: string): boolean {
	return (
		/browser:\s*"true"/u.test(withBlock) &&
		/save-playwright-cache:\s*\$\{\{\s*matrix\.shard == 0 && 'true' \|\| 'false' \}\}/u.test(
			withBlock,
		)
	);
}

function assertFabricShardHostedPlaywrightPreflight(
	workflow: string,
	job: string,
): void {
	const block = fabricJobBlock(workflow, job);
	const match = block.match(
		/- uses: \$\/\.github\/actions\/ci-runner-preflight\n {8}with:\n((?: {10}[^\n]+\n)+)/u,
	);
	assert.ok(
		match?.[1] && hostedPlaywrightPreflightWithInputs(match[1]),
		`${job} must run ci-runner-preflight with browser: "true" and shard-0 save wiring`,
	);
}

test("Fabric workspace shards use a pinned Chromium or install one", async () => {
	const workflow = await readFile(
		new URL("../.github/workflows/hobo-ci.yml", import.meta.url),
		"utf8",
	);
	const preflight = await readFile(
		new URL(
			"../.github/actions/ci-runner-preflight/action.yml",
			import.meta.url,
		),
		"utf8",
	);
	assert.doesNotMatch(workflow, /Decide Playwright install/u);
	assert.doesNotMatch(workflow, /job-needs-playwright-browser\.mts/u);
	for (const job of ["workspace_tests", "main_workspace_tests"])
		assertFabricShardHostedPlaywrightPreflight(workflow, job);
	assert.match(
		preflight,
		/Save Playwright headless shell \(fallback\)[\s\S]*inputs\.save-playwright-cache == 'true'/u,
	);
	assert.match(preflight, /Restore Playwright headless shell \(fallback\)/);
	assert.match(
		preflight,
		/actions\/cache\/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9/,
	);
	assert.match(
		preflight,
		/actions\/cache\/save@55cc8345863c7cc4c66a329aec7e433d2d1c52a9/,
	);
	assert.match(
		preflight,
		/playwright-chromium-headless-shell-\$\{\{ hashFiles\('scripts\/lib\/ci-runner-contract\.mts', 'scripts\/lib\/playwright-headless-shell-install\.mts', 'scripts\/lib\/playwright-headless-shell-archive\.mts', 'scripts\/ci\/install-hosted-playwright-browser\.mts'\) \}\}/,
	);
	assert.doesNotMatch(
		preflight,
		/restore-keys:[\s\S]*playwright-chromium-headless-shell-\$\{\{ runner\.arch \}\}-/u,
	);
	assert.match(
		preflight,
		/Install Playwright headless shell \(fallback\)\n\s+if: inputs\.browser == 'true' && steps\.playwright_browser_select\.outputs\.install == 'true'/u,
	);
	assert.match(preflight, /scripts\/ci\/select-playwright-browser\.mts/u);
	assert.match(preflight, /install-hosted-playwright-browser\.mts/);
	assert.doesNotMatch(preflight, /PLAYWRIGHT_BROWSERS_PATH=\/opt\/pw-browsers/);
});

test("Fabric shard Playwright preflight guard rejects missing browser or preflight step", async () => {
	const workflow = await readFile(
		new URL("../.github/workflows/hobo-ci.yml", import.meta.url),
		"utf8",
	);
	for (const job of ["workspace_tests", "main_workspace_tests"]) {
		const block = fabricJobBlock(workflow, job);
		const browserOff = workflow.replace(
			block,
			block.replace('browser: "true"', 'browser: "false"'),
		);
		assert.throws(
			() => assertFabricShardHostedPlaywrightPreflight(browserOff, job),
			/ci-runner-preflight with browser: "true"/u,
		);
		const stepRemoved = workflow.replace(
			block,
			block.replace(
				/ {6}- uses: \$\/\.github\/actions\/ci-runner-preflight\n {8}with:\n {10}browser: "true"\n {10}save-playwright-cache: \$\{\{ matrix\.shard == 0 && 'true' \|\| 'false' \}\}\n/,
				"",
			),
		);
		assert.throws(
			() => assertFabricShardHostedPlaywrightPreflight(stepRemoved, job),
			/ci-runner-preflight/u,
		);
	}
});

test("workflow conditions never read the secrets context", async () => {
	const directory = new URL("../.github/workflows/", import.meta.url);
	const files = (await readdir(directory)).filter((name) =>
		/\.ya?ml$/u.test(name),
	);
	assert.ok(files.length > 0);
	for (const name of files) {
		const lines = (await readFile(new URL(name, directory), "utf8")).split(
			"\n",
		);
		for (const [index, line] of lines.entries()) {
			const match = /^(\s*)if:\s*(.*)$/u.exec(line);
			if (!match) continue;
			const indent = match[1]?.length ?? 0;
			const condition = [match[2] ?? ""];
			if (/^[>|][+-]?$/u.test(condition[0] ?? "")) {
				for (let next = index + 1; next < lines.length; next += 1) {
					const continuation = lines[next] ?? "";
					const leading = /^\s*/u.exec(continuation)?.[0].length ?? 0;
					if (continuation.trim() && leading <= indent) break;
					condition.push(continuation.trim());
				}
			}
			assert.doesNotMatch(
				condition.join(" "),
				/\bsecrets\./u,
				`${name}:${index + 1}`,
			);
		}
	}
});

test("only the reviewed manual HoBo acceptance recipe is enabled", async () => {
	const actual = await readFile(
		new URL("../.github/workflows/hobo-ci-acceptance.yml", import.meta.url),
		"utf8",
	);
	assert.equal(
		actual,
		template,
		"the installable smoke template matches HoBo's actual acceptance job",
	);
	const result = await lint(await fixture({ [enabled]: actual }));
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /1 enabled workflow/);
});
const pullRequestTrigger = `  pull_request:
    types: [opened, synchronize, reopened, ready_for_review, converted_to_draft]
`;
const routeWithDraftGate = `  route:
    if: \${{ github.event_name != 'pull_request' || github.event.pull_request.draft == false }}
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
        with:
          persist-credentials: false
      - id: route
        uses: ./.github/actions/route-runner
`;
test("authoritative CI workflows are an allowed enabled set", async () => {
	const minimalHoboCi = `name: HoBo CI Fabric
on:
  push:
    branches: [main]
${pullRequestTrigger}jobs:
${routeWithDraftGate}  pr-lane:
    if: github.event_name == 'pull_request' && github.event.pull_request.draft == false
    runs-on: hobo
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
        with:
          clean: false
      - uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1
        with:
          node-version: "24"
`;
	const result = await lint(
		await fixture({
			[enabled]: template,
			"hobo-ci.yml": minimalHoboCi,
		}),
	);
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /2 enabled workflow/);
});
const trunkRunsOn =
	'${{ contains(fromJSON(\'["push","workflow_dispatch","merge_group","workflow_run"]\'), github.event_name) && \'hobo-trunk\' || \'hobo\' }}';
const routedRunsOn = "${{ needs.route.outputs.runner }}";
/** The main gate's shards: the plan job's second ask, then the run's route, then GitHub-hosted. */
const shardRunsOn =
	"${{ needs.main-gate-plan.outputs.shard_runner || needs.route.outputs.shard_runner }}";
const depsImageRunsOn = routedRunsOn;
const mergeShardRunsOn =
	"${{ needs.pr_gate_plan.outputs.shard_runner || needs.route.outputs.runner || 'ubuntu-24.04' }}";
const releasePagesRunsOn =
	"${{ needs.route.outputs.tier == 'github' && (needs.route.outputs.runner || 'ubuntu-24.04') || contains(fromJSON('[\"push\",\"workflow_dispatch\",\"merge_group\",\"workflow_run\"]'), github.event_name) && 'hobo-trunk' || 'hobo' }}";

test("repo-local composite actions require a prior pinned actions/checkout step", async () => {
	const disabledBad = `name: x
on:
  workflow_dispatch:
jobs:
  job:
    if: \${{ false }}
    runs-on: ubuntu-latest
    steps:
      - uses: ./.github/actions/ci-runner-preflight
`;
	const hoboCheckoutOnly = `name: x
on:
  workflow_dispatch:
jobs:
  job:
    if: \${{ false }}
    runs-on: ubuntu-latest
    steps:
      - uses: ./.github/actions/hobo-checkout
`;
	const disabledGood = `name: x
on:
  workflow_dispatch:
jobs:
  job:
    if: \${{ false }}
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
        with:
          sparse-checkout: .github/actions
      - uses: ./.github/actions/ci-runner-preflight
`;
	const badResult = await lint(
		await fixture({}, { "local-action-guard.yml": disabledBad }),
	);
	assert.equal(badResult.status, 1);
	assert.match(
		badResult.stderr,
		/repo-local action \.\/\.github\/actions\/ci-runner-preflight must follow a pinned actions\/checkout step/,
	);
	assert.equal(
		(
			await lint(
				await fixture({}, { "local-action-guard.yml": hoboCheckoutOnly }),
			)
		).status,
		0,
	);
	assert.equal(
		(await lint(await fixture({}, { "local-action-guard.yml": disabledGood })))
			.status,
		0,
	);
});

test("default-path checkouts on box runners keep the deps layer with clean false", async () => {
	const workflow = (inputs: string, runsOn = "hobo") => `name: HoBo CI Fabric
on:
  push:
    branches: [main]
jobs:
  pr-gate:
    runs-on: ${runsOn}
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1${inputs}
`;
	assert.equal(
		(
			await lint(
				await fixture({
					"hobo-ci.yml": workflow(
						"\n        with:\n          clean: false",
						trunkRunsOn,
					),
				}),
			)
		).status,
		0,
	);
	for (const inputs of [
		"",
		"\n        with:\n          clean: true",
		"\n        with:\n          repository: Hobo-Labs/HoBo",
	]) {
		const result = await lint(
			await fixture({ "hobo-ci.yml": workflow(inputs) }),
		);
		assert.equal(result.status, 1);
		assert.match(result.stderr, /must set clean: false/);
	}
	for (const inputs of [
		"\n        with:\n          path: elsewhere",
		"\n        with:\n          repository: Hobo-Labs/ts-autocode",
	])
		assert.equal(
			(
				await lint(
					await fixture({
						"hobo-ci.yml": workflow(inputs, trunkRunsOn),
					}),
				)
			).status,
			0,
		);
});

test("authoritative CI jobs choose between hobo and the trunk label only", async () => {
	const hoboCi = (runsOn: string) => `name: HoBo CI Fabric
on:
  push:
    branches: [main]
${pullRequestTrigger}jobs:
${routeWithDraftGate}  pr-lane:
    if: github.event_name == 'pull_request' && github.event.pull_request.draft == false
    runs-on: hobo
    steps:
      - run: true
  main-gate:
    if: github.event_name != 'pull_request'
    runs-on: ${runsOn}
    steps:
      - run: true
`;
	const accepted = await lint(
		await fixture({ "hobo-ci.yml": hoboCi(trunkRunsOn) }),
	);
	assert.equal(accepted.status, 0, accepted.stderr);
	const trunkOnPr = hoboCi(trunkRunsOn).replace(
		"runs-on: hobo",
		`runs-on: ${trunkRunsOn}`,
	);
	const rejectedTrunkOnPr = await lint(
		await fixture({ "release-hobo.yml": trunkOnPr }),
	);
	assert.equal(rejectedTrunkOnPr.status, 1);
	assert.match(rejectedTrunkOnPr.stderr, /PR-only jobs must use plain hobo/);
	for (const runsOn of [
		"${{ needs.route.outputs.runner || 'ubuntu-24.04' }}",
		trunkRunsOn.replace("'hobo-trunk'", "'ubuntu-latest'"),
		"ubuntu-latest",
	]) {
		const result = await lint(await fixture({ "hobo-ci.yml": hoboCi(runsOn) }));
		assert.equal(result.status, 1, runsOn);
		assert.match(result.stderr, /runs-on must be hobo or the trunk label/);
	}
});

test("trunk-label-routing rejects shared hobo on push, merge-group and dispatch jobs", async () => {
	const workflow = (event: string, runsOn: string) => `name: Routing
on:
  ${event}:
jobs:
  build:
    runs-on: ${runsOn}
    steps:
      - run: true
`;
	for (const event of [
		"push",
		"merge_group",
		"workflow_dispatch",
		"workflow_run",
	]) {
		const shared = await lint(
			await fixture({ "pricing-ci.yml": workflow(event, "hobo") }),
		);
		assert.equal(shared.status, 1, event);
		assert.match(
			shared.stderr,
			/trunk-label-routing: push\/merge_group\/workflow_dispatch-capable jobs must use the trunk label expression/,
		);
		const trunk = await lint(
			await fixture({ "pricing-ci.yml": workflow(event, trunkRunsOn) }),
		);
		assert.equal(trunk.status, 0, trunk.stderr);
	}
});

test("deps-image routing confines the unpromoted PR build to its approved runners", async () => {
	const workflow = (runsOn: string, command: string) => `name: Routing
on:
${pullRequestTrigger}jobs:
${routeWithDraftGate}  ci-deps-image:
    needs: route
    if: \${{ !cancelled() && needs.route.result == 'success' && github.event_name == 'pull_request' }}
    runs-on: ${runsOn}
    steps:
      - name: Build
        run: ${command}
`;
	const build =
		"bash packages/providers/ci/gh-actions/deploy/ci-runner/deps/build-deps.sh --no-promote";
	// The fallback may validate a candidate, but never promotes it.
	const boxed = await lint(
		await fixture({ "hobo-ci.yml": workflow(depsImageRunsOn, build) }),
	);
	assert.equal(boxed.status, 0, boxed.stderr);
	const unguarded = await lint(
		await fixture({
			"hobo-ci.yml": workflow(depsImageRunsOn, build).replace(
				"needs.route.result == 'success' && ",
				"",
			),
		}),
	);
	assert.equal(unguarded.status, 1);
	for (const runsOn of [trunkRunsOn, "hobo"]) {
		const shared = await lint(
			await fixture({ "hobo-ci.yml": workflow(runsOn, build) }),
		);
		assert.equal(shared.status, 1, runsOn);
		assert.match(
			shared.stderr,
			/box-label-routing: a job that runs deps\/build-deps\.sh must use the deps-image runner expression/,
		);
	}

	const borrowed = await lint(
		await fixture({ "hobo-ci.yml": workflow(depsImageRunsOn, "true") }),
	);
	assert.equal(borrowed.status, 0, borrowed.stderr);
	const bare = await lint(
		await fixture({ "hobo-ci.yml": workflow("hobo-box", build) }),
	);
	assert.equal(bare.status, 1);
	// The box label comes from the route job's answer, so the job must need it.
	const unrouted = await lint(
		await fixture({
			"hobo-ci.yml": workflow(depsImageRunsOn, build).replace(
				"    needs: route\n",
				"",
			),
		}),
	);
	assert.equal(unrouted.status, 1);
	assert.match(unrouted.stderr, /must need the route job/);
	// A comment naming the script does not make a job a deps image build.
	const commented = await lint(
		await fixture({
			"hobo-ci.yml": workflow("hobo", "true").replace(
				"    steps:",
				"    # see packages/providers/ci/gh-actions/deploy/ci-runner/deps/build-deps.sh\n    steps:",
			),
		}),
	);
	assert.equal(commented.status, 0, commented.stderr);
});
test("trunk-label-routing requires plain hobo on PR-only jobs, including folded conditions", async () => {
	const workflow = (runsOn: string) => `name: Routing
on:
${pullRequestTrigger}  workflow_dispatch:
jobs:
  hello-bindle-fixture-quarantine:
    if: >-
      github.event_name == 'pull_request' &&
      (github.event.pull_request.draft == false) &&
      contains(github.event.pull_request.labels.*.name, 'hobo/e2e-quarantine')
    runs-on: ${runsOn}
    steps:
      - run: true
`;
	const shared = await lint(
		await fixture({ "examples-e2e.yml": workflow("hobo") }),
	);
	assert.equal(shared.status, 0, shared.stderr);
	const trunk = await lint(
		await fixture({ "examples-e2e.yml": workflow(trunkRunsOn) }),
	);
	assert.equal(trunk.status, 1);
	assert.match(
		trunk.stderr,
		/trunk-label-routing: PR-only jobs must use plain hobo/,
	);
	const prOnlyWorkflow = await lint(
		await fixture({
			"examples-e2e.yml": workflow(trunkRunsOn).replace(
				"  workflow_dispatch:\n",
				"",
			),
		}),
	);
	assert.equal(prOnlyWorkflow.status, 1);
	assert.match(prOnlyWorkflow.stderr, /PR-only jobs must use plain hobo/);
});

test("every trunk-capable CI and release job requests the trunk label by default", async () => {
	for (const file of [
		"hobo-ci.yml",
		"hobo-ci-acceptance.yml",
		"examples-e2e.yml",
		"dev-env-smoke.yml",
		"release-hobo.yml",
		"release-hobo-pr.yml",
		"pricing-ci.yml",
		"release-pricing.yml",
	]) {
		const text = await readFile(
			new URL(`../.github/workflows/${file}`, import.meta.url),
			"utf8",
		);
		const lines = text.split("\n");
		const jobsIndex = lines.indexOf("jobs:");
		assert.notEqual(jobsIndex, -1, file);
		const starts = lines
			.map((line, index) => ({ line, index }))
			.filter(
				({ line, index }) =>
					index > jobsIndex && /^ {2}[A-Za-z0-9_-]+:$/.test(line),
			)
			.map(({ index }) => index);
		assert.ok(starts.length > 0, file);
		for (const [position, start] of starts.entries()) {
			const block = lines
				.slice(start, starts[position + 1] ?? lines.length)
				.join("\n");
			if ((lines[start] ?? "").startsWith("  relay-")) {
				assert.match(
					block,
					/^ {4}uses: relayrunner\/actions\/\.github\/workflows\/relay\.yml@[0-9a-f]{40}$/m,
					`${file}:${lines[start]}`,
				);
				assert.match(
					block,
					/^ {4}permissions: \{\}$/m,
					`${file}:${lines[start]}`,
				);
				continue;
			}
			const runsOn = block.match(/^ {4}runs-on: (.*)$/m)?.[1];
			assert.ok(runsOn, `${file}:${lines[start]} has no runs-on`);
			const relay = `relay-${(lines[start] ?? "").trim().slice(0, -1)}`;
			if (
				runsOn ===
				`\${{ needs.${relay}.result == 'success' && needs.${relay}.outputs.runner || 'ubuntu-24.04' }}`
			) {
				assert.match(
					block,
					new RegExp(`^ {4}needs: (?:${relay}|\\[${relay}[,\\]])`, "m"),
					`${file}:${lines[start]} must need its relay`,
				);
				continue;
			}
			if (
				(file === "release-hobo.yml" &&
					lines[start] === "  release-hobo-integration:") ||
				(file === "release-hobo-pr.yml" &&
					lines[start] === "  release-integration:")
			) {
				assert.equal(runsOn, "ubuntu-24.04", `${file}:${lines[start]}`);
				continue;
			}
			// release-hobo-cli builds the CLI release-npm runs with its OIDC token.
			if (
				file === "release-hobo.yml" &&
				((lines[start] ?? "").startsWith("  release-npm:") ||
					(lines[start] ?? "").startsWith("  release-hobo-cli:"))
			) {
				assert.equal(
					runsOn,
					"ubuntu-24.04",
					`${file}:${lines[start]} must use GitHub-hosted runners for npm OIDC`,
				);
				continue;
			}
			if (
				file === "release-hobo.yml" &&
				[
					"  release-toolchain-image:",
					"  release-oci-build-tag:",
					"  release-oci-build-cli:",
					"  release-oci-build-mcp:",
					"  release-publish:",
					"  release-attest:",
					"  release-service-images:",
					"  release-tag:",
					"  release-github:",
				].includes(lines[start] ?? "")
			) {
				assert.equal(
					runsOn,
					"ubuntu-24.04",
					`${file}:${lines[start]} pulls GHCR images or attests, which trunk pods were too slow for`,
				);
				continue;
			}
			const condition =
				block.match(/^ {4}if:([^\n]*(?:\n {6}[^\n]*)*)/m)?.[1] ?? "";
			if (
				file === "release-pricing.yml" &&
				lines[start] === "  pricing-release-publish:"
			) {
				assert.equal(runsOn, "ubuntu-24.04");
				assert.match(
					condition,
					/needs\.pricing-release-pack\.result == 'success'/,
				);
				assert.match(
					condition,
					/startsWith\(github\.ref, 'refs\/tags\/pricing-v'\)/,
				);
				assert.match(block, /id-token: write/);
				continue;
			}
			if ((lines[start] ?? "") === "  route:") {
				assert.equal(
					runsOn,
					file === "hobo-ci.yml" ? "ubuntu-slim" : "ubuntu-24.04",
					`${file}: route`,
				);
				assert.match(
					block,
					/uses: (?:[$.]\/\.github|\.\/\.ci-trusted\/\.github)\/actions\/route-runner$/m,
				);
				continue;
			}
			if (
				file === "hobo-ci.yml" &&
				(lines[start] ?? "") === "  pr_gate_plan:"
			) {
				assert.equal(runsOn, "ubuntu-slim", `${file}: pr_gate_plan`);
				assert.match(
					block,
					/^ {4}needs: (route|\[route[,\]])/m,
					`${file}: pr_gate_plan must need route`,
				);
				assert.doesNotMatch(
					block,
					/pnpm-install\.mts/,
					`${file}: pr_gate_plan must not run pnpm-install`,
				);
				const usesMatches = [...block.matchAll(/uses:\s*([^\s]+)/g)].map(
					(match) => match[1] ?? "",
				);
				assert.ok(
					usesMatches.length > 0,
					`${file}: pr_gate_plan must checkout`,
				);
				for (const target of usesMatches) {
					assert.match(
						target,
						/^(?:actions\/checkout@[0-9a-f]{40}|(?:[$.]\/\.github|\.\/\.ci-trusted\/\.github)\/actions\/ci-trace)$/,
						`${file}: pr_gate_plan disallowed action ${target}`,
					);
				}
				continue;
			}
			if (
				file === "release-hobo-pr.yml" &&
				(lines[start] ?? "") === "  scope:"
			) {
				assert.equal(runsOn, "ubuntu-slim", `${file}: scope`);
				assert.doesNotMatch(
					block,
					/pnpm-install\.mts/,
					`${file}: scope must not run pnpm-install`,
				);
				const usesMatches = [...block.matchAll(/uses:\s*([^\s]+)/g)].map(
					(match) => match[1] ?? "",
				);
				assert.ok(usesMatches.length > 0, `${file}: scope must checkout`);
				for (const target of usesMatches) {
					assert.match(
						target,
						/^actions\/checkout@[0-9a-f]{40}$/,
						`${file}: scope disallowed action ${target}`,
					);
				}
				continue;
			}
			// A required gate runs no action on GitHub-hosted too. `always()` is for
			// PR gates that still summarize upstream jobs; `!cancelled()` is for
			// release train gates that must drop when the run is cancelled.
			if (runsOn === "ubuntu-24.04" || runsOn === "ubuntu-slim") {
				assert.match(
					condition,
					/always\(\)|!cancelled\(\)/,
					`${file}:${lines[start]}`,
				);
				assert.doesNotMatch(block, /uses:/, `${file}:${lines[start]}`);
				continue;
			}
			// A routed job asks for the label the route job chose, which is the
			// trunk label for trunk events when the fleet is taking jobs.
			if (
				runsOn === routedRunsOn ||
				(file === "hobo-ci.yml" &&
					lines[start] === "  data-live:" &&
					runsOn ===
						"${{ needs.route.outputs.runner == 'hobo' && 'ubuntu-24.04' || needs.route.outputs.runner }}") ||
				(file === "hobo-ci.yml" &&
					(lines[start] === "  scripts-tests:" ||
						lines[start] === "  pr_gate_plan:") &&
					runsOn ===
						"${{ needs.route.result == 'success' && (needs.route.outputs.runner || 'ubuntu-24.04') || 'ubuntu-24.04' }}")
			) {
				assert.match(
					block,
					/^ {4}needs: (route|\[route[,\]])/m,
					`${file}:${lines[start]} must need route`,
				);
				continue;
			}
			if (
				file === "release-hobo.yml" &&
				lines[start] === "  release-pages-browser-wit-smoke:"
			) {
				assert.equal(
					runsOn,
					"${{ needs.route.outputs.tier == 'github' && (needs.route.outputs.runner || 'ubuntu-24.04') || (github.event_name == 'merge_group' && 'agent37' || (contains(fromJSON('[\"push\",\"workflow_dispatch\",\"merge_group\",\"workflow_run\"]'), github.event_name) && 'hobo-trunk' || 'hobo')) }}",
					`${file}:${lines[start]}`,
				);
				continue;
			}
			// The main gate's shards and finish job follow the plan job's second
			// ask, then the run's route, so they need both.
			if (runsOn === shardRunsOn) {
				assert.equal(file, "hobo-ci.yml", `${file}:${lines[start]}`);
				assert.match(
					lines[start] ?? "",
					/^ {2}(main_workspace_tests|main_gate_finish):$/,
				);
				assert.match(block, /^ {4}needs: \[route, [^\n]*main-gate-plan/m);
				continue;
			}
			if (runsOn === mergeShardRunsOn) {
				assert.equal(file, "hobo-ci.yml", `${file}:${lines[start]}`);
				assert.equal(lines[start], "  workspace_tests:");
				assert.match(block, /^ {4}needs: \[route, [^\n]*pr_gate_plan/m);
				continue;
			}
			if (runsOn === releasePagesRunsOn) {
				assert.equal(file, "release-hobo.yml", `${file}:${lines[start]}`);
				assert.match(
					lines[start] ?? "",
					/^ {2}release-pages(-stable)?:$/,
					`${file}:${lines[start]}`,
				);
				assert.match(block, /^ {4}needs: \[route,/m);
				continue;
			}
			// The deps-image route chooses the box or a hosted Docker context.
			if (file === "hobo-ci.yml")
				assert.match(
					lines[start] ?? "",
					/^ {2}ci-deps-image:$/,
					`${file}:${lines[start]} is not routed`,
				);
			if ((lines[start] ?? "") === "  ci-deps-image:") {
				assert.equal(runsOn, depsImageRunsOn, `${file}: ci-deps-image`);
				continue;
			}
			const quarantineCondition =
				">- github.event_name == 'pull_request' && (github.event.pull_request.draft == false) && contains(github.event.pull_request.labels.*.name, 'hobo/e2e-quarantine')";
			const prOnly =
				(/github\.event_name == 'pull_request'/.test(condition) &&
					!condition.includes("||")) ||
				condition.replaceAll(/\s+/g, " ").trim() === quarantineCondition;
			assert.equal(
				runsOn,
				prOnly ? "hobo" : trunkRunsOn,
				`${file}:${lines[start]}`,
			);
		}
	}
});
test("a checkout without enabled workflows still passes", async () => {
	assert.equal((await lint(await fixture())).status, 0);
});
test("every other recognized workflow filename remains forbidden", async () => {
	for (const name of ["ci.yml", "hobo-ci-acceptance.yaml", "CI.YML"]) {
		const result = await lint(
			await fixture({ [enabled]: template, [name]: template }),
		);
		assert.equal(result.status, 1);
		assert.match(result.stderr, /approved CI fabric set/);
	}
});
for (const [name, original, changed] of [
	[
		"hosted runner fallback",
		`runs-on: ${trunkRunsOn}`,
		"runs-on: ubuntu-latest",
	],
	[
		"dynamic runner override",
		`runs-on: ${trunkRunsOn}`,
		"runs-on: ${{ vars.RUNNER }}",
	],
	["automatic events", "  workflow_dispatch:", "  push:"],
	[
		"extra automatic event",
		"  workflow_dispatch:",
		"  workflow_dispatch:\n  pull_request:",
	],
	["write permissions", "  contents: read", "  contents: write"],
	[
		"OIDC permission",
		"  contents: read",
		"  contents: read\n  id-token: write",
	],
	[
		"disabled job",
		`    runs-on: ${trunkRunsOn}`,
		"    if: ${{ false }}\n    runs-on: hobo",
	],
	["unbounded timeout", "    timeout-minutes: 10\n", ""],
	[
		"floating action",
		"actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
		"actions/checkout@v4",
	],
	[
		"extra job",
		"jobs:\n",
		"jobs:\n  hosted:\n    runs-on: ubuntu-latest\n    steps:\n      - run: true\n",
	],
] as const) {
	test(`the approved filename cannot enable ${name}`, async () => {
		assert.ok(template.includes(original));
		const result = await lint(
			await fixture({ [enabled]: template.replace(original, changed) }),
		);
		assert.equal(result.status, 1);
		assert.match(result.stderr, /differs from its reviewed recipe/);
	});
}
test("the preserved CI job-disable policy remains enforced", async () => {
	const root = await fixture({ [enabled]: template });
	await mkdir(join(root, ".github/workflows-disabled"));
	const path = join(root, ".github/workflows-disabled/ci.yml");
	await writeFile(
		path,
		"jobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - run: true\n",
	);
	assert.equal((await lint(root)).status, 1);
	await writeFile(
		path,
		"jobs:\n  build:\n    if: ${{ false }}\n    runs-on: ubuntu-latest\n    steps:\n      - run: true\n",
	);
	assert.equal((await lint(root)).status, 0);
});

test("the optional JIT smoke verifies runner identity without the full workflow steps", () => {
	assert.match(
		template,
		/jit_only:\n\s+description:[^\n]+\n\s+required: false\n\s+type: boolean\n\s+default: false/,
	);
	assert.equal(
		(template.match(/if: \$\{\{ !inputs\.jit_only \}\}/g) ?? []).length,
		4,
	);
	const match = template.match(
		/ {6}- name: Verify HoBo JIT runner\n[\s\S]+? {8}run: \|\n([\s\S]+?) {6}- uses: actions\/checkout@/,
	);
	assert.ok(match?.[1]);
	const script = match[1]
		.split("\n")
		.map((line) => line.slice(10))
		.join("\n");
	const env = {
		PATH: process.env.PATH,
		RUNNER_NAME: "hobo-12345678-1234-4234-8234-123456789abc",
		RUNNER_ENVIRONMENT: "self-hosted",
		GITHUB_EVENT_NAME: "workflow_dispatch",
		GITHUB_RUN_ID: "100",
		GITHUB_RUN_ATTEMPT: "1",
	};
	const run = (runnerEnvironment: string) =>
		spawnSync("bash", ["-c", script], {
			env: { ...env, RUNNER_ENVIRONMENT: runnerEnvironment },
			encoding: "utf8",
		});
	const success = run("self-hosted");
	assert.equal(success.status, 0, success.stderr);
	assert.match(success.stdout, /hobo-jit-smoke run=100 attempt=1 runner=hobo-/);
	assert.notEqual(run("github-hosted").status, 0);
});

async function smokeFixture() {
	const root = await fixture();
	const isolatedEnv = { PATH: process.env.PATH };
	for (const args of [
		["init", "--quiet"],
		[
			"-c",
			"user.name=HoBo Test",
			"-c",
			"user.email=test@example.test",
			"-c",
			"core.hooksPath=/dev/null",
			"commit",
			"--quiet",
			"--allow-empty",
			"-m",
			"smoke fixture",
		],
	]) {
		const result = spawnSync("git", args, {
			cwd: root,
			encoding: "utf8",
			env: isolatedEnv,
		});
		assert.equal(result.status, 0, result.stderr);
	}
	const revision = spawnSync("git", ["rev-parse", "HEAD"], {
		cwd: root,
		encoding: "utf8",
		env: isolatedEnv,
	});
	assert.equal(revision.status, 0, revision.stderr);
	const sha = revision.stdout.trim();
	const match = template.match(
		/ {10}node --input-type=module <<'NODE'\n([\s\S]+?) {10}NODE/,
	);
	assert.ok(
		match,
		"the reviewed recipe contains its native Node evidence check",
	);
	const source = match[1];
	assert.ok(source);
	const script = source
		.split("\n")
		.map((line) => line.slice(10))
		.join("\n");
	const env = {
		...isolatedEnv,
		RUNNER_NAME: "hobo-12345678-1234-4234-8234-123456789abc",
		RUNNER_ENVIRONMENT: "self-hosted",
		GITHUB_EVENT_NAME: "workflow_dispatch",
		GITHUB_REPOSITORY: "hobo/test",
		EXPECTED_REPOSITORY: "hobo/test",
		GITHUB_REF: "refs/heads/smoke",
		EXPECTED_REF: "refs/heads/smoke",
		GITHUB_SHA: sha,
		EXPECTED_SHA: sha,
		GITHUB_RUN_ID: "100",
		GITHUB_RUN_ATTEMPT: "1",
	};
	return { root, env, script, sha };
}

test("the smoke check records native identity and real checked-out revision without claiming routing attestation", async () => {
	const h = await smokeFixture();
	const result = spawnSync(process.execPath, ["--input-type=module"], {
		cwd: h.root,
		env: h.env,
		input: h.script,
		encoding: "utf8",
	});
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(
		JSON.parse(await readFile(join(h.root, "hobo-ci-acceptance.json"), "utf8")),
		{
			schemaVersion: 1,
			repository: "hobo/test",
			ref: "refs/heads/smoke",
			sha: h.sha,
			runId: "100",
			runAttempt: "1",
			runnerName: h.env.RUNNER_NAME,
			runnerEnvironment: "self-hosted",
			routingAttestation: false,
		},
	);
});
for (const [name, override] of [
	["hosted runner", { RUNNER_ENVIRONMENT: "github-hosted" }],
	["unrecognized runner name", { RUNNER_NAME: "GitHub Actions 1" }],
	[
		"wrong checkout",
		{ EXPECTED_SHA: "0".repeat(40), GITHUB_SHA: "0".repeat(40) },
	],
	["wrong repository", { GITHUB_REPOSITORY: "someone/else" }],
	["wrong event", { GITHUB_EVENT_NAME: "push" }],
] as const) {
	test(`the smoke check rejects ${name}`, async () => {
		const h = await smokeFixture();
		const result = spawnSync(process.execPath, ["--input-type=module"], {
			cwd: h.root,
			env: { ...h.env, ...override },
			input: h.script,
			encoding: "utf8",
		});
		assert.notEqual(result.status, 0);
		await assert.rejects(readFile(join(h.root, "hobo-ci-acceptance.json")));
	});
}
