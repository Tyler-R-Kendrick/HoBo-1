import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	asList,
	asObject,
	asText,
	type JsonValue,
} from "../ci/attestation.mts";
import { GIT_LOCATION_VARIABLES } from "../ci/local-attest.mts";
import { packagesScriptsTestsImport } from "../ci/scripts-test-imports.mts";
import {
	gitLsFiles,
	readShard,
	selectShard,
} from "../lib/unit-test-selection.ts";
import { workflowDocument } from "../lib/workflow-job-steps.mts";
import { testRunner } from "./support/test-runner.ts";

const { describe, it } = await testRunner();

// The scope step's git commands must act on the temporary repositories below,
// never on the one a pre-commit hook is committing.
for (const name of GIT_LOCATION_VARIABLES) delete process.env[name];

const jobs = asObject(
	workflowDocument(readFileSync(".github/workflows/hobo-ci.yml", "utf8")).jobs,
);

type Step = Readonly<{
	name: string;
	uses: string;
	run: string;
	if: string;
	timeout: JsonValue | undefined;
	with: Readonly<Record<string, JsonValue>>;
}>;
type Job = Readonly<{
	name: string;
	needs: readonly string[];
	if: string;
	runsOn: string;
	steps: readonly Step[];
}>;

function parseStep(value: JsonValue): Step {
	const source = asObject(value);
	return {
		name: asText(source?.name) ?? "",
		uses: asText(source?.uses) ?? "",
		run: asText(source?.run) ?? "",
		if: asText(source?.if) ?? "",
		timeout: source?.["timeout-minutes"],
		with: asObject(source?.with) ?? {},
	};
}

/** The fields of one job these tests read; an absent field reads as empty. */
function job(id: string): Job {
	const source = asObject(jobs?.[id]);
	assert.ok(source, `missing job ${id}`);
	const single = asText(source.needs);
	return {
		name: asText(source.name) ?? "",
		needs:
			single === undefined
				? (asList(source.needs) ?? []).flatMap((entry) => asText(entry) ?? [])
				: [single],
		if: asText(source.if) ?? "",
		runsOn: asText(source["runs-on"]) ?? "",
		steps: (asList(source.steps) ?? []).map(parseStep),
	};
}

function step(entry: Job, name: string): Step {
	const found = entry.steps.find((candidate) => candidate.name === name);
	assert.ok(found, `missing step ${name}`);
	return found;
}

/** The routed `runs-on` expression, as the route job's other consumers use it. */
const ROUTED = "${{ needs.route.outputs.runner }}";

const scripts = job("scripts-tests");
const gate = job("pr-gate");
const SCOPE = "Decide whether the change reaches scripts, tests or workflows";
const LANE = "Scripts tests";
const GATE_STEP = "Require successful validation and workspace tests";
const BUILD = "Build the packages the scripts tests import";

function git(cwd: string, ...args: string[]): string {
	const run = spawnSync("git", args, { cwd, encoding: "utf8" });
	assert.equal(run.status, 0, run.stderr);
	return run.stdout.trim();
}

/** A repository whose head commit adds `changed` on top of a base commit. */
function repository(changed: readonly string[]) {
	const root = mkdtempSync(join(tmpdir(), "hobo-scripts-scope-"));
	git(root, "init", "-q", "-b", "main");
	git(root, "config", "user.email", "test@example.invalid");
	git(root, "config", "user.name", "test");
	git(root, "config", "commit.gpgsign", "false");
	writeFileSync(join(root, "README.md"), "base\n");
	git(root, "add", "-A");
	git(root, "commit", "-q", "-m", "base");
	const base = git(root, "rev-parse", "HEAD");
	for (const file of changed) {
		mkdirSync(join(root, file, ".."), { recursive: true });
		writeFileSync(join(root, file), "changed\n");
	}
	git(root, "add", "-A");
	git(root, "commit", "-q", "--allow-empty", "-m", "change");
	return { root, base };
}

/** Runs the scope step in `cwd` and returns what it wrote to GITHUB_OUTPUT. */
function scope(
	cwd: string,
	mergeGroupBase: string,
	eventName = mergeGroupBase ? "merge_group" : "pull_request",
): string {
	const output = join(cwd, ".github-output");
	writeFileSync(output, "");
	const run = spawnSync("bash", ["-c", step(scripts, SCOPE).run], {
		cwd,
		encoding: "utf8",
		env: {
			...process.env,
			GITHUB_EVENT_NAME: eventName,
			GITHUB_OUTPUT: output,
			MERGE_GROUP_BASE_SHA: mergeGroupBase,
		},
	});
	assert.equal(run.status, 0, run.stderr);
	return readFileSync(output, "utf8").trim();
}

describe("the scripts lane is a pull-request gate", () => {
	it("runs pnpm run test:scripts on the routed runner for pull requests and on the auxiliary runner or GitHub-hosted fallback for merge groups", () => {
		assert.equal(scripts.name, "Scripts tests");
		assert.ok(scripts.needs.includes("route"));
		assert.ok(scripts.needs.includes("ci-runner-image"));
		assert.equal(scripts.runsOn, ROUTED);
		assert.match(scripts.if, /!cancelled\(\)/u);
		assert.match(scripts.if, /github\.event_name == 'pull_request'/u);
		assert.match(scripts.if, /github\.event_name == 'merge_group'/u);
		assert.match(scripts.if, /attested-jobs.*scripts-tests/u);
		const lane = step(scripts, LANE);
		assert.equal(
			lane.run.trim(),
			'if command -v mise >/dev/null 2>&1; then\n  python_bin="$(mise which python3)"\n  test -x "$python_bin"\n  export PATH="$(dirname "$python_bin"):$PATH"\nfi\nenv -u GITHUB_HEAD_REF -u GITHUB_BASE_REF pnpm run test:scripts --shard="$SHARD/$SHARD_TOTAL"',
		);
		assert.equal(lane.if, "steps.scope.outputs.run == 'true'");
		// The pinned toolchain (Node 24 from mise.toml) is in place first:
		// under Node 22 pnpm prints an engine warning into turbo's JSON.
		const names = scripts.steps.map((entry) => entry.uses || entry.name);
		const preflight = names.indexOf("$/.github/actions/ci-runner-preflight");
		assert.ok(preflight >= 0, "the job runs ci-runner-preflight");
		assert.equal(scripts.steps[preflight]?.with.tools, "python");
		assert.ok(preflight < names.indexOf(LANE));
		assert.ok(names.indexOf(SCOPE) < names.indexOf(LANE));
	});

	it("adds the selected Python binary to the scripts test PATH", () => {
		const dir = mkdtempSync(join(tmpdir(), "hobo-scripts-python-"));
		const tools = join(dir, "tools");
		const pythonDir = join(dir, "python");
		try {
			mkdirSync(tools);
			mkdirSync(pythonDir);
			writeFileSync(join(pythonDir, "python3"), "#!/bin/sh\nexit 0\n", {
				mode: 0o755,
			});
			writeFileSync(
				join(tools, "mise"),
				'#!/bin/sh\nprintf "%s\\n" "$TEST_PYTHON"\n',
				{ mode: 0o755 },
			);
			writeFileSync(join(tools, "pnpm"), "#!/bin/sh\ncommand -v python3\n", {
				mode: 0o755,
			});
			const result = spawnSync("bash", ["-e", "-c", step(scripts, LANE).run], {
				encoding: "utf8",
				env: {
					...process.env,
					PATH: `${tools}:${process.env.PATH}`,
					TEST_PYTHON: join(pythonDir, "python3"),
					SHARD: "0",
					SHARD_TOTAL: "4",
				},
			});
			assert.equal(result.status, 0, result.stderr);
			assert.equal(result.stdout.trim(), join(pythonDir, "python3"));
			const missing = spawnSync("bash", ["-e", "-c", step(scripts, LANE).run], {
				encoding: "utf8",
				env: {
					...process.env,
					PATH: `${tools}:${process.env.PATH}`,
					TEST_PYTHON: join(pythonDir, "missing"),
					SHARD: "0",
					SHARD_TOTAL: "4",
				},
			});
			assert.notEqual(missing.status, 0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("does not enable a retired route dispatch", () => {
		const probe = /inputs\.route == 'boat'|inputs\.boat_queue_probe/u;
		assert.doesNotMatch(job("pr_gate_plan").if, probe);
		assert.doesNotMatch(scripts.if, probe);
		for (const id of [
			"ci-runner-image",
			"data-live",
			"main-gate-plan",
			"main_gate_finish",
		]) {
			assert.doesNotMatch(job(id).if, probe);
		}
	});

	it("runs all scripts test files once across the required matrix", () => {
		const source = asObject(jobs?.["scripts-tests"]);
		const strategy = asObject(source?.strategy);
		assert.equal(strategy?.["fail-fast"], false);
		const matrix = asObject(strategy?.matrix);
		const shards = asList(matrix?.shard);
		assert.ok(shards);
		assert.deepEqual(shards, [0, 1, 2, 3]);
		const steps = asList(source?.steps) ?? [];
		const lane = steps.map(asObject).find((entry) => entry?.name === LANE);
		const env = asObject(lane?.env);
		assert.equal(env?.SHARD, "${{ strategy.job-index }}");
		assert.equal(env?.SHARD_TOTAL, "${{ strategy.job-total }}");
		const files = gitLsFiles(["scripts/test/*.test.ts"]).sort();
		assert.ok(files.length > 0);
		const partitions = shards.map((_, index) => {
			const shard = readShard([`--shard=${index}/${shards.length}`]);
			assert.ok(shard);
			return selectShard(files, shard);
		});
		assert.ok(partitions.every((partition) => partition.length > 0));
		assert.deepEqual(partitions.flat().sort(), files);
		const trace = steps
			.map(asObject)
			.find((entry) => entry?.name === "CI trace");
		assert.equal(asObject(trace?.with)?.disambiguator, "${{ matrix.shard }}");
		const prune = step(scripts, "Prune Turbo cache");
		const save = step(scripts, "Save Turbo cache");
		assert.equal(save.uses, "$/.github/actions/turbo-cache");
		assert.match(prune.if, /matrix\.shard == 0/u);
		assert.match(save.if, /^always\(\) && matrix\.shard == 0 && /u);
		assert.equal(
			scripts.steps.filter((entry) => entry.uses === save.uses).length,
			2,
		);
	});

	it("builds each scripts-test shard's import roots and the affected-lanes union", () => {
		assert.ok(!("scripts-tests-build" in (jobs ?? {})));
		const build = step(scripts, BUILD);
		assert.equal(build.if, "steps.scope.outputs.run == 'true'");
		assert.equal(build.timeout, 25);
		assert.equal(asObject(jobs?.["scripts-tests"])?.["timeout-minutes"], 40);
		const rawSteps = asList(asObject(jobs?.["scripts-tests"])?.steps) ?? [];
		const rawBuild = rawSteps
			.map(asObject)
			.find((item) => item?.name === BUILD);
		const buildEnv = asObject(rawBuild?.env);
		assert.equal(buildEnv?.SHARD, "${{ strategy.job-index }}");
		assert.equal(buildEnv?.SHARD_TOTAL, "${{ strategy.job-total }}");
		assert.match(build.run, /turbo run build\b/u);
		assert.ok(
			build.run.includes("--concurrency=${HOBO_TURBO_BUILD_CONCURRENCY:-100%}"),
		);
		assert.ok(!build.run.includes("HOBO_TURBO_CONCURRENCY"));
		assert.match(build.run, /git diff --name-only "\$BASE" HEAD/u);
		assert.match(
			build.run,
			/scripts\/ci\/affected-lanes\.mts --base="\$BASE"/u,
		);
		assert.ok(build.run.includes('"${AFFECTED[@]}"'));
		assert.match(
			build.run,
			/\$\{#IMPORTED\[@\]\} == 0 && \$\{#AFFECTED\[@\]\} == 0/u,
		);
		assert.match(
			build.run,
			/node --import tsx scripts\/ci\/scripts-test-imports\.mts/u,
		);
		assert.ok(build.run.includes('--shard="$SHARD/$SHARD_TOTAL"'));
		assert.ok(build.run.includes('"${IMPORTED[@]}"'));
		const imported = packagesScriptsTestsImport();
		for (const name of [
			"@hobo/cli",
			"@hobo/manifest-bindings",
			"@hobo/cloud-vercel",
			"@hobo/secrets-infisical",
			"@hobo/secrets-claim-adapters",
		])
			assert.ok(imported.includes(name), `the import graph misses ${name}`);
		const derived = spawnSync(
			"node",
			["--import", "tsx", "scripts/ci/scripts-test-imports.mts"],
			{ encoding: "utf8" },
		);
		assert.equal(derived.status, 0, derived.stderr);
		const filters = derived.stdout.trim().split("\n");
		for (const name of imported)
			assert.ok(
				filters.includes(`--filter=${name}...`),
				`the derived build filters miss --filter=${name}...`,
			);
		const shards = Array.from({ length: 4 }, (_, index) => {
			const shard = readShard([`--shard=${index}/4`]);
			assert.ok(shard);
			return packagesScriptsTestsImport(shard);
		});
		assert.deepEqual([...new Set(shards.flat())].sort(), [...imported].sort());
		assert.ok(shards.every((shard) => shard.length < imported.length));
		const knownFile = "scripts/test/bundle-sqlite-sdk.test.ts";
		const owner = Array.from({ length: 4 }, (_, index) => {
			const shard = readShard([`--shard=${index}/4`]);
			assert.ok(shard);
			return selectShard([knownFile], shard).length > 0;
		}).findIndex(Boolean);
		assert.notEqual(owner, -1);
		assert.ok(shards[owner]?.includes("@hobo/runtime-core"));
		const pluginTest = "scripts/test/check-agent-plugin.test.ts";
		const pluginOwner = Array.from({ length: 4 }, (_, index) => {
			const shard = readShard([`--shard=${index}/4`]);
			assert.ok(shard);
			return selectShard([pluginTest], shard).length > 0;
		}).findIndex(Boolean);
		assert.notEqual(pluginOwner, -1);
		assert.ok(shards[pluginOwner]?.includes("@hobo/cli"));
		for (let index = 0; index < 4; index++) {
			const result = spawnSync(
				"node",
				[
					"--import",
					"tsx",
					"scripts/ci/scripts-test-imports.mts",
					`--shard=${index}/4`,
				],
				{ encoding: "utf8" },
			);
			assert.equal(result.status, 0, result.stderr);
			assert.deepEqual(
				result.stdout.trim().split("\n"),
				shards[index]?.map((name) => `--filter=${name}...`),
			);
		}
		const files = gitLsFiles(["scripts/test/*.test.ts"]);
		const emptyIndex = Array.from(
			{ length: files.length + 1 },
			(_, index) => index,
		).find((index) => {
			const shard = readShard([`--shard=${index}/${files.length + 1}`]);
			return shard !== undefined && selectShard(files, shard).length === 0;
		});
		assert.notEqual(emptyIndex, undefined);
		const empty = spawnSync(
			"node",
			[
				"--import",
				"tsx",
				"scripts/ci/scripts-test-imports.mts",
				`--shard=${emptyIndex}/${files.length + 1}`,
			],
			{ encoding: "utf8" },
		);
		assert.equal(empty.status, 0, empty.stderr);
		assert.equal(empty.stdout, "");
		const names = scripts.steps.map((entry) => entry.uses || entry.name);
		assert.ok(names.indexOf("Install dependencies") < names.indexOf(BUILD));
		assert.ok(
			names.indexOf("$/.github/actions/turbo-cache") < names.indexOf(BUILD),
		);
		assert.ok(names.indexOf(BUILD) < names.indexOf(LANE));
		assert.equal(
			scripts.steps.filter((entry) => /turbo run build\b/u.test(entry.run))
				.length,
			1,
		);
	});

	it("restores the main build and this lane's own cache in every shard", () => {
		const cache = step(scripts, "Turbo cache").with;
		assert.equal(asText(cache["preferred-job"]), "scripts-tests");
		assert.equal(asText(cache["main-build"]), "true");
	});

	it("keeps Turbo credentials for same-repository pull requests and withholds them from merge groups and forks", () => {
		const cache = step(scripts, "Turbo cache").with;
		assert.equal(
			cache["turbo-token"],
			"${{ (github.event_name == 'pull_request' && !github.event.pull_request.head.repo.fork) && secrets.TURBO_TOKEN || '' }}",
		);
		assert.equal(
			cache["remote-mode"],
			"${{ (github.event_name == 'pull_request' && !github.event.pull_request.head.repo.fork) && 'remote:rw' || 'remote:ro' }}",
		);
	});

	it("passes no build artifact between jobs", () => {
		for (const entry of scripts.steps) {
			assert.doesNotMatch(entry.uses, /^actions\/(?:up|down)load-artifact@/u);
			assert.doesNotMatch(entry.run, /scripts-tests-dist/u);
		}
	});

	it("fails closed in each shard when the two-commit build base is empty", () => {
		const root = mkdtempSync(join(tmpdir(), "hobo-scripts-build-"));
		try {
			git(root, "init", "-q", "-b", "main");
			const run = spawnSync("bash", ["-c", step(scripts, BUILD).run], {
				cwd: root,
				encoding: "utf8",
				env: { ...process.env, RUNNER_TEMP: root },
			});
			assert.notEqual(run.status, 0);
			assert.match(run.stderr, /build base is empty/u);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("never waits for the deps image", () => {
		assert.ok(!scripts.needs.includes("ci-deps-image"));
	});

	for (const [changed, expected] of [
		[["scripts/ci/route-runner.mts"], "run=true"],
		[["scripts/test/route-runner.test.ts"], "run=true"],
		[["test/actions-policy.test.ts"], "run=true"],
		[[".github/workflows/hobo-ci.yml"], "run=true"],
		[["docs/ci/performance.md", "packages/ci/core/src/index.ts"], "run=false"],
		[["scriptsx/a.ts", "testing/a.ts", "x/.github/a.yml"], "run=false"],
	] as const)
		it(`decides ${expected} for a merge group that changes ${changed.join(", ")}`, () => {
			const { root, base } = repository(changed);
			try {
				assert.equal(scope(root, base), expected);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		});

	it("re-verifies a fetched merge-group base in the scripts scope", () => {
		const run = step(scripts, SCOPE).run;
		assert.match(run, /if ! git cat-file -e /u);
		assert.match(
			run,
			/git fetch --no-tags --depth=1 origin "\$MERGE_GROUP_BASE_SHA"\n\s+git cat-file -e /u,
		);
	});

	it("compares a pull request's merge commit with its first parent", () => {
		const { root, base } = repository(["docs/a.md"]);
		try {
			git(root, "checkout", "-q", "-b", "topic", base);
			mkdirSync(join(root, "scripts"));
			writeFileSync(join(root, "scripts", "a.ts"), "x\n");
			git(root, "add", "-A");
			git(root, "commit", "-q", "-m", "topic");
			git(root, "checkout", "-q", "main");
			git(root, "merge", "-q", "--no-ff", "-m", "merge", "topic");
			assert.equal(scope(root, ""), "run=true");
			git(root, "reset", "-q", "--hard", "HEAD^1");
			git(root, "checkout", "-q", "-b", "docs-only", base);
			writeFileSync(join(root, "docs.md"), "x\n");
			git(root, "add", "-A");
			git(root, "commit", "-q", "-m", "docs");
			git(root, "checkout", "-q", "main");
			git(root, "merge", "-q", "--no-ff", "-m", "merge", "docs-only");
			assert.equal(scope(root, ""), "run=false");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("runs the lane when the merge-group base is missing", () => {
		const { root } = repository(["docs/a.md"]);
		try {
			assert.equal(scope(root, "", "merge_group"), "run=true");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("is required by the PR impact gate", () => {
		assert.equal(gate.name, "PR impact gate");
		assert.ok(!gate.needs.includes("scripts-tests-build"));
		assert.ok(gate.needs.includes("scripts-tests"));
		assert.match(gate.if, /always\(\)/u);
	});

	it("accepts scripts success or a complete verified local run", () => {
		const script = step(gate, GATE_STEP).run;
		const passing = {
			PLAN_RESULT: "success",
			FORMAL_RESULT: "success",
			SMOKE_RESULT: "skipped",
			VALIDATION_RESULT: "success",
			WORKSPACE_RESULT: "success",
			ROUTE_RESULT: "success",
			ATTESTED: "",
			ATTESTED_JOBS: "",
		};
		const attestedAll = {
			PLAN_RESULT: "skipped",
			FORMAL_RESULT: "success",
			SMOKE_RESULT: "skipped",
			VALIDATION_RESULT: "skipped",
			WORKSPACE_RESULT: "skipped",
			ROUTE_RESULT: "success",
			ATTESTED: "true",
			ATTESTED_JOBS:
				'["pr_gate_plan","pr_gate_validation","workspace_tests","pr_affected","scripts-tests"]',
		};
		for (const [event, affected] of [
			["pull_request", "success"],
			["pull_request", "skipped"],
			["merge_group", "skipped"],
		] as const)
			for (const others of [passing, attestedAll]) {
				// A skipped affected-lanes job passes a pull request only when attested.
				if (
					event === "pull_request" &&
					affected === "skipped" &&
					others === passing
				)
					continue;
				for (const result of [
					"success",
					"failure",
					"cancelled",
					"skipped",
					"",
				]) {
					const run = spawnSync("bash", ["-c", script], {
						encoding: "utf8",
						env: {
							...process.env,
							...others,
							EVENT_NAME: event,
							AFFECTED_RESULT: affected,
							SCRIPTS_RESULT: result,
						},
					});
					const expected =
						result === "success" ||
						(result === "skipped" && others === attestedAll);
					assert.equal(
						run.status === 0,
						expected,
						`${event} ${JSON.stringify(others)} scripts=${result}: ${run.stderr}`,
					);
					if (!expected)
						assert.match(run.stderr, /Scripts tests did not succeed/u);
				}
			}
	});

	it("rejects a skipped scripts job without its own verified evidence", () => {
		const script = step(gate, GATE_STEP).run;
		for (const [route, attested, jobs] of [
			["failure", "true", '["scripts-tests"]'],
			["success", "false", '["scripts-tests"]'],
			["success", "true", '["workspace_tests"]'],
			["success", "true", '["scripts-tests-extra"]'],
		] as const) {
			const run = spawnSync("bash", ["-c", script], {
				encoding: "utf8",
				env: {
					...process.env,
					EVENT_NAME: "pull_request",
					PLAN_RESULT: "success",
					VALIDATION_RESULT: "success",
					WORKSPACE_RESULT: "success",
					AFFECTED_RESULT: "success",
					SCRIPTS_RESULT: "skipped",
					FORMAL_RESULT: "success",
					SMOKE_RESULT: "skipped",
					ROUTE_RESULT: route,
					ATTESTED: attested,
					ATTESTED_JOBS: jobs,
				},
			});
			assert.notEqual(run.status, 0);
			assert.match(run.stderr, /Scripts tests did not succeed/u);
		}
	});

	it("does not give merge-group jobs a second Boat route ask", () => {
		const workflow = readFileSync(
			new URL("../../.github/workflows/hobo-ci.yml", import.meta.url),
			"utf8",
		);
		assert.equal(workflow.includes("id: merge-group-boat"), false);
		assert.equal(workflow.includes("merge-group-aux-runner"), false);
		assert.equal(/\n\s+route: boat\n/u.test(workflow), false);
		assert.equal(job("pr_gate_plan").runsOn, "ubuntu-slim");
		assert.equal(job("scripts-tests").runsOn, ROUTED);
	});
});
