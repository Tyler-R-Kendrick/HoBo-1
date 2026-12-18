import assert from "node:assert/strict";
import { type SpawnSyncReturns, spawnSync } from "node:child_process";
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
import {
	gateRelayIf,
	gateRelayRunsOn,
	LINUX_RELAY_INPUTS,
	lintActionsRepository,
	relayIf,
	relayRunsOn,
} from "../scripts/checks/lint-actions.ts";
import { asObject, asText } from "../scripts/ci/attestation.mts";
import { workflowDocument } from "../scripts/lib/workflow-job-steps.mts";

const template = await readFile(
	new URL(
		"../packages/internal/providers/ci/gh-actions/templates/hobo-ci-smoke.yml",
		import.meta.url,
	),
	"utf8",
);
const enabled = "hobo-ci-acceptance.yml";
const acceptanceRunsOn =
	'${{ contains(fromJSON(\'["push","workflow_dispatch","merge_group","workflow_run"]\'), github.event_name) && \'hobo-trunk\' || \'hobo\' }}';
const acceptance = await readFile(
	new URL(`../.github/workflows/${enabled}`, import.meta.url),
	"utf8",
);
const actionPinReleaseLabel = / # v\d+\.\d+\.\d+(?=\n|$)/gu;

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

test("keeps workflow fixtures out of trunk promotion gates", async () => {
	const workflow = await readFile(
		new URL("../.github/workflows/hobo-ci.yml", import.meta.url),
		"utf8",
	);
	assert.match(
		workflow,
		/run: mise run --skip-tools --output interleave ci:verify/u,
	);
	const tasks = await readFile(
		new URL("../.mise/tasks/fabric.toml", import.meta.url),
		"utf8",
	);
	assert.match(tasks, /node --no-warnings scripts\/ci\/workflow\.mts verify/u);
	assert.doesNotMatch(workflow, /pnpm run test:unit/u);
	const lane = (name: string) =>
		readFile(new URL(`../scripts/ci/lanes/${name}`, import.meta.url), "utf8");
	const contract =
		"node --import ./scripts/lib/ts-loader.mts tools/ci-guard/bin/assert-ci-contract.ts";
	const validation = await lane("pr-gate-validation.sh");
	assert.ok(validation.includes(contract));
	assert.doesNotMatch(validation, /ci-runner-image-contract\.test/u);
	assert.match(validation, /agent:check -- --promotion --base/u);
	assert.match(validation, /mise run --skip-tools ci:check-wide/u);
	assert.ok((await lane("ci-guard.sh")).includes(contract));
	assert.deepEqual(JSON.parse(await lane("pr-gate-validation.json")).events, [
		"pull_request",
		"merge_group",
	]);
	const guard = JSON.parse(await lane("ci-guard.json"));
	assert.deepEqual(guard.events, ["workflow_dispatch"]);
	assert.deepEqual(guard.jobs, ["ci-guard"]);
	assert.match(
		await lane("ci-guard.sh"),
		/pnpm --filter @hobo\/ci-guard run test/u,
	);
});

test("Fabric prepares Chromium only for selected browser tests", async () => {
	const workflow = await readFile(
		new URL("../.github/workflows/hobo-ci.yml", import.meta.url),
		"utf8",
	);
	assert.match(
		workflow,
		/runs-on: \$\{\{ needs\.relay-validate\.outputs\.runner \}\}/u,
	);
	assert.doesNotMatch(workflow, /browser: \$\{\{/u);
	const dependentTests = await readFile(
		new URL("../scripts/ci/dependent-tests.mts", import.meta.url),
		"utf8",
	);
	assert.match(
		dependentTests,
		/if \(!plans\.some\(\(plan\) => workspaceTestsNeedChromium\(plan\)\)\) return 0/u,
	);
	assert.match(dependentTests, /\["scripts\/ci\/chromium\.sh"/u);
	assert.doesNotMatch(
		workflow,
		/^ {2}(?:route|lanes|main_workspace_tests):$/mu,
	);
});

test("Fabric retries interrupted validation without accepting failed checks", async () => {
	const workflow = await readFile(
		new URL("../.github/workflows/hobo-ci.yml", import.meta.url),
		"utf8",
	);
	const filter = workflow.match(/retry="\$\(jq -c '([\s\S]+?)'/u)?.[1];
	assert.ok(filter);
	const job = {
		name: "Validate planned checks",
		status: "completed",
		conclusion: "failure",
		steps: [],
	};
	for (const [jobs, retry] of [
		[[job], true],
		[
			[{ ...job, steps: [{ name: "Run checks", conclusion: "failure" }] }],
			false,
		],
		[[{ ...job, steps: null }], false],
		[[{ ...job, conclusion: "cancelled" }], false],
		[[{ ...job, conclusion: "success" }], false],
		[[job, job], false],
		[[], false],
	] as const) {
		const result: SpawnSyncReturns<string> = spawnSync("jq", ["-c", filter], {
			input: JSON.stringify({ jobs }),
			encoding: "utf8",
		});
		assert.equal(result.status, 0, result.stderr);
		assert.equal(result.stdout.trim(), String(retry));
	}
	assert.match(workflow, /steps: &validation-steps/u);
	assert.match(workflow, /steps: \*validation-steps/u);
	const gate = workflow
		.match(/GATE: >-\s+([\s\S]*?\}\})/u)?.[1]
		?.replace(/\s+/gu, " ");
	assert.equal(
		gate,
		[
			"${{ needs.validate-retry.result == 'success' || needs.validate-direct.result == 'success' ||",
			"(needs.validate.result == 'success' &&",
			"((needs.validate.outputs.local == 'success' && needs.validate.outputs.groups == '') ||",
			"(needs.validate.outputs.groups != '' && needs.validate-parts.result == 'success' &&",
			"(github.event_name == 'merge_group' || github.event.pull_request.head.repo.full_name != github.repository ||",
			"needs.validate.outputs.worker-evidence == 'true' || steps.tested.outcome == 'success')))) }}",
		].join(" "),
	);
});

test("every Fabric job after another states its status condition, so a skipped stack-top never skips it", async () => {
	const jobs = asObject(
		workflowDocument(
			await readFile(
				new URL("../.github/workflows/hobo-ci.yml", import.meta.url),
				"utf8",
			),
		).jobs,
	);
	assert.ok(jobs);
	const implicit = Object.entries(jobs)
		.map(([id, job]) => ({ id, job: asObject(job) }))
		.filter(
			({ job }) =>
				job?.needs !== undefined &&
				!/\b(?:always|cancelled|failure|success)\(\)/u.test(
					asText(job.if) ?? "",
				),
		)
		.map(({ id }) => id);
	assert.deepEqual(implicit, []);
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
	assert.equal(
		acceptance.replace(actionPinReleaseLabel, ""),
		template.replace(actionPinReleaseLabel, ""),
		"the installable smoke template matches HoBo's actual acceptance job",
	);
	const result = await lint(await fixture({ [enabled]: acceptance }));
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /1 enabled workflow/);
});
const pullRequestTrigger = `  pull_request:
    types: [opened, synchronize, reopened, ready_for_review, converted_to_draft]
`;
const relayUses =
	"relayrunner/actions/.github/workflows/relay.yml@75ca5b9bd0fefa7ef9d4dcac71d8d25841d70edf";
function relayed(
	id: string,
	condition: string,
	steps: string,
	request = LINUX_RELAY_INPUTS.map(
		([provider, label]) => `${provider}: ${label}`,
	).join("\n      "),
): string {
	const relay = `relay-${id}`;
	return `  ${relay}:
    if: ${condition}
    permissions: {}
    uses: ${relayUses}
${request ? `    with:\n      ${request}\n` : ""}  ${id}:
    needs: [${relay}]
    if: ${relayIf(relay)}
    runs-on: ${relayRunsOn(relay)}
    steps:
${steps}`;
}
const routeWithDraftGate = relayed(
	"route",
	"${{ github.event_name != 'pull_request' || github.event.pull_request.draft == false }}",
	`      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
        with:
          persist-credentials: false
      - id: route
        uses: ./.github/actions/route-runner
`,
	"",
);
test("authoritative CI workflows are an allowed enabled set", async () => {
	const minimalHoboCi = `name: HoBo CI Fabric
on:
  push:
    branches: [main]
${pullRequestTrigger}jobs:
${routeWithDraftGate}${relayed(
	"pr-lane",
	"${{ github.event_name != 'pull_request' || github.event.pull_request.draft == false }}",
	`      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
        with:
          clean: false
      - uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1
        with:
          node-version: "24"
`,
	"",
)}`;
	const result = await lint(
		await fixture({
			[enabled]: acceptance,
			"hobo-ci.yml": minimalHoboCi,
		}),
	);
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /2 enabled workflow/);
});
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

function withBlock(lines: readonly string[]): RegExp {
	const comment = " {6}#[^\\n]*\\n";
	const escaped = lines.map(
		(line) => ` {6}${line.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`,
	);
	return new RegExp(
		`^ {4}with:\\n(?:${comment})*${escaped.join(`\\n(?:${comment})*`)}\\n?$`,
		"m",
	);
}

test("CI and release jobs use their relay except independent Fabric recovery and reporting", async () => {
	for (const file of [
		"hobo-ci.yml",
		"lane-bucket.yml",
		"examples-e2e.yml",
		"dev-env-smoke.yml",
		"release-hobo.yml",
		"pricing-ci.yml",
		"aws-emulator.yml",
		"cloudflare-workerd.yml",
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
		const ids = starts.map((start) => (lines[start] ?? "").trim().slice(0, -1));
		const blocks = new Map(
			starts.map((start, position) => [
				ids[position] ?? "",
				lines.slice(start, starts[position + 1] ?? lines.length).join("\n"),
			]),
		);
		assert.ok(blocks.size > 0, file);
		for (const [id, block] of blocks) {
			const at = `${file}:${id}`;
			if (
				file === "hobo-ci.yml" &&
				[
					"validation-probe",
					"direct-probe",
					"required-checks",
					"validate-retry",
					"stack-top",
				].includes(id)
			) {
				assert.match(block, /^ {4}runs-on: ubuntu-latest$/mu, at);
				continue;
			}
			if (at === "hobo-ci.yml:validate-direct") {
				assert.match(
					block,
					/^ {4}runs-on: \$\{\{ needs\.validation-probe\.outputs\.runner \}\}$/mu,
				);
				continue;
			}
			if (id.startsWith("relay-")) {
				assert.ok(blocks.has(id.slice("relay-".length)), `${at} routes no job`);
				assert.match(
					block,
					/^ {4}uses: relayrunner\/actions\/\.github\/workflows\/relay\.yml@[0-9a-f]{40}(?: # v\d+\.\d+\.\d+)?$/m,
					at,
				);
				assert.match(block, /^ {4}permissions: \{\}$/m, at);
				if (
					[
						"cd-site.yml:relay-candidate",
						"cd-site.yml:relay-publish",
						"release-hobo.yml:relay-release-publish",
						"release-hobo.yml:relay-release-publish-cli",
						"release-hobo.yml:relay-release-service-images",
						"release-hobo.yml:relay-release-npm",
						"release-hobo.yml:relay-release-tag",
					].includes(at)
				) {
					assert.match(block, withBlock(["github: ubuntu-latest"]), at);
				} else if (
					at === "hobo-ci.yml:relay-validate-parts" ||
					at === "pricing-ci.yml:relay-pricing-gate"
				) {
					assert.match(
						block,
						withBlock(
							at.startsWith("hobo-ci")
								? ["os: linux", "cpus: 4", "github: ubuntu-latest"]
								: ["os: linux", "cpus: 4"],
						),
						at,
					);
				} else if (
					[
						"lane-bucket.yml",
						"examples-e2e.yml",
						"dev-env-smoke.yml",
						"pricing-ci.yml",
						"aws-emulator.yml",
						"cloudflare-workerd.yml",
					].includes(file)
				) {
					assert.doesNotMatch(block, /^ {4}with:/m, at);
				} else if (file === "hobo-ci.yml") {
					assert.match(
						block,
						withBlock(
							id === "relay-lint-cache-seed"
								? ["github: ubuntu-latest"]
								: ["os: linux", "github: ubuntu-latest"],
						),
						at,
					);
				} else if (file === "provider-ledger.yml") {
					assert.doesNotMatch(block, /^ {4}with:/m, at);
				} else {
					assert.match(
						block,
						withBlock(
							LINUX_RELAY_INPUTS.map(
								([provider, label]) => `${provider}: ${label}`,
							),
						),
						at,
					);
				}
				assert.doesNotMatch(block, /^ {4}runs-on:/m, at);
				continue;
			}
			if (
				/^ {4}uses: \.\/\.github\/workflows\/lane-bucket\.yml$/m.test(block)
			) {
				assert.equal(file, "hobo-ci.yml", at);
				assert.doesNotMatch(block, /^ {4}runs-on:/m, at);
				continue;
			}
			const relay = `relay-${id}`;
			assert.ok(blocks.has(relay), `${at} has no relay`);
			const gate = /^ {4}if: .*\balways\(\)/m.test(blocks.get(relay) ?? "");
			const fabricReporter = file === "hobo-ci.yml" && id === "required-checks";
			const header = block.split("\n");
			assert.ok(
				header.includes(
					`    runs-on: ${gate && (file !== "hobo-ci.yml" || fabricReporter) ? gateRelayRunsOn(relay) : relayRunsOn(relay)}`,
				),
				at,
			);
			const condition = gate ? gateRelayIf(relay) : relayIf(relay);
			assert.ok(header.includes(`    if: ${condition}`), at);
			assert.match(
				block,
				new RegExp(`^ {4}needs: \\[${relay}[,\\]]`, "m"),
				`${at} must need its relay first`,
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
			await fixture({ [enabled]: acceptance, [name]: acceptance }),
		);
		assert.equal(result.status, 1);
		assert.match(result.stderr, /approved CI fabric set/);
	}
});
for (const [name, original, changed] of [
	[
		"hosted runner fallback",
		`runs-on: ${acceptanceRunsOn}`,
		"runs-on: ubuntu-latest",
	],
	[
		"dynamic runner override",
		`runs-on: ${acceptanceRunsOn}`,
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
		`    runs-on: ${acceptanceRunsOn}`,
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
		assert.ok(acceptance.includes(original));
		const result = await lint(
			await fixture({ [enabled]: acceptance.replace(original, changed) }),
		);
		assert.equal(result.status, 1);
		assert.match(result.stderr, /differs from its reviewed recipe/);
	});
}
test("the preserved CI job-disable policy remains enforced", async () => {
	const root = await fixture({ [enabled]: acceptance });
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
		acceptance,
		/jit_only:\n\s+description:[^\n]+\n\s+required: false\n\s+type: boolean\n\s+default: false/,
	);
	assert.equal(
		(acceptance.match(/if: \$\{\{ !inputs\.jit_only \}\}/g) ?? []).length,
		4,
	);
	const match = acceptance.match(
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
	const match = acceptance.match(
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
