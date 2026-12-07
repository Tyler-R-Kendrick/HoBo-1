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
import { asList, asObject, asText } from "../ci/attestation.mts";
import { relayRunsOn } from "../checks/lint-actions.ts";
import { type Lane, loadLanes, plan } from "../ci/ci-lanes.mts";
import { GIT_LOCATION_VARIABLES } from "../ci/local-attest.mts";
import { packagesScriptsTestsImport } from "../ci/scripts-test-imports.mts";
import {
	gitLsFiles,
	readShard,
	selectShard,
} from "../lib/unit-test-selection.ts";
import {
	calledWorkflowPath,
	workflowDocument,
} from "../lib/workflow-job-steps.mts";
import { testRunner } from "./support/test-runner.ts";

const { describe, it } = await testRunner();

for (const name of GIT_LOCATION_VARIABLES) delete process.env[name];

const LANE_DIR = join(process.cwd(), "scripts/ci/lanes");
const LANE_SCRIPT = join(LANE_DIR, "scripts-tests.sh");
const SCOPE_SCRIPT = join(LANE_DIR, "scripts-tests.scope.sh");
const laneScript = readFileSync(LANE_SCRIPT, "utf8");
const scopeScript = readFileSync(SCOPE_SCRIPT, "utf8");
const lanes = loadLanes(LANE_DIR);
const found = lanes.find((candidate) => candidate.id === "scripts-tests");
assert.ok(found, "missing lane scripts-tests");
const lane: Lane = found;
const fabricText = readFileSync(".github/workflows/hobo-ci.yml", "utf8");
const jobs = asObject(workflowDocument(fabricText).jobs);

function fabricJob(id: string) {
	const source = asObject(jobs?.[id]);
	assert.ok(source, `missing job ${id}`);
	const called = calledWorkflowPath(source);
	const calledJob =
		called === undefined
			? source
			: Object.values(
					asObject(workflowDocument(readFileSync(called, "utf8")).jobs) ?? {},
				)
					.map((entry) => asObject(entry) ?? {})
					.find((entry) => entry.steps !== undefined);
	assert.ok(calledJob, `${id} calls no job with steps`);
	return {
		name: asText(source.name) ?? "",
		needs: (asList(source.needs) ?? []).flatMap((entry) => asText(entry) ?? []),
		with: asObject(source.with) ?? {},
		runsOn: asText(calledJob["runs-on"]) ?? "",
		steps: (asList(calledJob.steps) ?? []).map((value) => {
			const step = asObject(value);
			return {
				name: asText(step?.name) ?? "",
				uses: asText(step?.uses) ?? "",
				run: asText(step?.run) ?? "",
				with: asObject(step?.with) ?? {},
			};
		}),
	};
}

function git(cwd: string, ...args: string[]): string {
	const run = spawnSync("git", args, { cwd, encoding: "utf8" });
	assert.equal(run.status, 0, run.stderr);
	return run.stdout.trim();
}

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

function scope(
	cwd: string,
	mergeGroupBase: string,
	eventName = mergeGroupBase ? "merge_group" : "pull_request",
): string {
	const run = spawnSync("bash", [SCOPE_SCRIPT], {
		cwd,
		encoding: "utf8",
		env: {
			...process.env,
			EVENT_NAME: eventName,
			MERGE_GROUP_BASE_SHA: mergeGroupBase,
		},
	});
	assert.ok(run.status === 0 || run.status === 78, run.stderr);
	return run.status === 0 ? "run=true" : "run=false";
}

function scopeOutput(cwd: string, base: string) {
	const list = join(cwd, ".selected");
	const run = spawnSync("bash", [SCOPE_SCRIPT], {
		cwd,
		encoding: "utf8",
		env: {
			...process.env,
			EVENT_NAME: "pull_request",
			CI_BASE: base,
			SCRIPTS_TESTS_LIST: list,
		},
	});
	let selected: string[] | undefined;
	try {
		selected = readFileSync(list, "utf8").split("\n").filter(Boolean);
	} catch {
		selected = undefined;
	}
	return { status: run.status, stdout: run.stdout, selected };
}

function importingRepository() {
	const root = mkdtempSync(join(tmpdir(), "hobo-scripts-select-"));
	git(root, "init", "-q", "-b", "main");
	git(root, "config", "user.email", "test@example.invalid");
	git(root, "config", "user.name", "test");
	git(root, "config", "commit.gpgsign", "false");
	mkdirSync(join(root, "scripts", "test"), { recursive: true });
	mkdirSync(join(root, "scripts", "lib"), { recursive: true });
	mkdirSync(join(root, "deploy", "workflows"), { recursive: true });
	writeFileSync(join(root, "scripts", "lib", "a.mts"), "export const a = 1;\n");
	writeFileSync(join(root, "deploy", "workflows", "w.yml"), "on: push\n");
	writeFileSync(
		join(root, "scripts", "test", "a.test.ts"),
		'import { a } from "../lib/a.mts";\nexport { a };\n',
	);
	writeFileSync(
		join(root, "scripts", "test", "w.test.ts"),
		'import { readFileSync } from "node:fs";\nreadFileSync("deploy/workflows/w.yml", "utf8");\n',
	);
	for (const name of ["b", "c", "d", "e", "f", "g"])
		writeFileSync(join(root, "scripts", "test", `${name}.test.ts`), "x\n");
	git(root, "add", "-A");
	git(root, "commit", "-q", "-m", "base");
	return { root, base: git(root, "rev-parse", "HEAD") };
}

function planned(attestedJobs: readonly string[]): boolean {
	return plan({
		lanes: [lane],
		event: "pull_request",
		changed: ["scripts/ci/route-runner.mts"],
		attestedJobs,
		scope: () => ({ needed: true, reason: "test" }),
		targetSeconds: 240,
		maxBuckets: 3,
		cpus: 4,
	}).planned.some((run) => run.startsWith("scripts-tests:"));
}

describe("the scripts lane is a pull-request gate", () => {
	it("runs pnpm run test:scripts as a sharded lane for pull requests and merge groups", () => {
		assert.equal(lane.name, "Scripts tests");
		assert.deepEqual([...lane.events].sort(), ["merge_group", "pull_request"]);
		assert.equal(lane.paths, undefined);
		assert.equal(lane.privileged, null);
		assert.equal(lane.turbo, true);
		assert.equal(lane.timeout_minutes, 40);
		assert.equal(lane.needs.install, true);
		assert.equal(lane.needs.python, true);
		assert.deepEqual(lane.jobs, ["scripts-tests"]);
		assert.ok(!("scripts-tests" in (jobs ?? {})));
		assert.ok(!("scripts-tests-build" in (jobs ?? {})));
		assert.ok(
			laneScript.includes(
				'timeout 12m env -u GITHUB_HEAD_REF -u GITHUB_BASE_REF pnpm run test:scripts --shard="$SHARD/$SHARD_TOTAL"',
			),
		);
		assert.ok(
			laneScript.includes('SHARD="${LANE_SHARD:?LANE_SHARD is required}"'),
		);
		assert.ok(
			laneScript.includes(
				'SHARD_TOTAL="${LANE_SHARDS:?LANE_SHARDS is required}"',
			),
		);
		assert.ok(
			laneScript.indexOf("scripts-tests.scope.sh") <
				laneScript.indexOf("pnpm run test:scripts"),
		);
	});

	it("gives the lane's bucket the pinned Python and the routed runner", () => {
		const result = plan({
			lanes: [lane],
			event: "pull_request",
			changed: null,
			attestedJobs: [],
			scope: () => ({ needed: true, reason: "test" }),
			targetSeconds: 240,
			maxBuckets: 3,
			cpus: 4,
		});
		assert.ok(result.buckets.length > 0);
		for (const bucket of result.buckets) {
			assert.equal(bucket.python, true);
			assert.match(bucket.tools, /\bpython\b/u);
			assert.equal(bucket.install, true);
			assert.deepEqual(bucket.relay, { os: "linux" });
		}
		const bucketJob = fabricJob("lanes");
		assert.equal(bucketJob.runsOn, relayRunsOn("relay-lane"));
		assert.equal(bucketJob.with.tools, "${{ matrix.bucket.tools }}");
		assert.equal(
			bucketJob.with["relay-os"],
			"${{ matrix.bucket.relay.os || '' }}",
		);
		const preflight = bucketJob.steps.find(
			(entry) => entry.uses === "$/.github/actions/ci-runner-preflight",
		);
		assert.equal(preflight?.with.tools, "${{ inputs.tools }}");
		const names = bucketJob.steps.map((entry) => entry.uses || entry.name);
		assert.ok(
			names.indexOf("$/.github/actions/ci-runner-preflight") <
				names.indexOf("Run lanes"),
		);
		assert.ok(
			names.indexOf("Test from a detached HEAD, as the merge queue does") <
				names.indexOf("Run lanes"),
		);
	});

	it("adds the selected Python binary to the scripts test PATH", () => {
		const python = laneScript.slice(laneScript.indexOf("if command -v mise"));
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
			const run = (pythonPath: string) =>
				spawnSync("bash", ["-e", "-c", python], {
					encoding: "utf8",
					env: {
						...process.env,
						PATH: `${tools}:${process.env.PATH}`,
						TEST_PYTHON: pythonPath,
						SHARD: "0",
						SHARD_TOTAL: "4",
					},
				});
			const result = run(join(pythonDir, "python3"));
			assert.equal(result.status, 0, result.stderr);
			assert.equal(result.stdout.trim(), join(pythonDir, "python3"));
			assert.notEqual(run(join(pythonDir, "missing")).status, 0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("runs all scripts test files once across the required shards", () => {
		assert.equal(lane.shards, 4);
		const shards = Array.from({ length: lane.shards }, (_, index) => index);
		const files = gitLsFiles(["scripts/test/*.test.ts"]).sort();
		assert.ok(files.length > 0);
		const partitions = shards.map((index) => {
			const shard = readShard([`--shard=${index}/${shards.length}`]);
			assert.ok(shard);
			return selectShard(files, shard);
		});
		assert.ok(partitions.every((partition) => partition.length > 0));
		assert.deepEqual(partitions.flat().sort(), files);
		const result = plan({
			lanes: [lane],
			event: "merge_group",
			changed: null,
			attestedJobs: [],
			scope: () => ({ needed: true, reason: "test" }),
			targetSeconds: 240,
			maxBuckets: 3,
			cpus: 4,
		});
		assert.deepEqual(
			[...result.planned].sort(),
			shards.map((index) => `scripts-tests:${index}/4`),
		);
	});

	it("builds each scripts-test shard's import roots and the affected-lanes union", () => {
		const build = laneScript.slice(
			laneScript.indexOf(
				"node --import tsx scripts/ci/scripts-test-imports.mts",
			),
			laneScript.indexOf("if command -v mise"),
		);
		assert.match(build, /timeout 25m pnpm exec turbo run build\b/u);
		assert.ok(
			build.includes('--concurrency="${HOBO_TURBO_BUILD_CONCURRENCY:-100%}"'),
		);
		assert.ok(!laneScript.includes("HOBO_TURBO_CONCURRENCY"));
		assert.match(build, /git diff --name-only "\$BASE" HEAD/u);
		assert.match(build, /scripts\/ci\/affected-lanes\.mts --base="\$BASE"/u);
		assert.ok(build.includes('"${AFFECTED[@]}"'));
		assert.match(
			build,
			/\$\{#IMPORTED\[@\]\} == 0 && \$\{#AFFECTED\[@\]\} == 0/u,
		);
		assert.ok(build.includes('--shard="$SHARD/$SHARD_TOTAL"'));
		assert.ok(build.includes('"${IMPORTED[@]}"'));
		assert.equal(laneScript.match(/turbo run build\b/gu)?.length, 1);
		assert.ok(
			laneScript.indexOf("turbo run build") <
				laneScript.indexOf("pnpm run test:scripts"),
		);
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
	});

	it("restores the main build in every bucket and never holds the Turbo token", () => {
		const cache = fabricJob("lanes").steps.find(
			(entry) => entry.name === "Turbo cache",
		);
		assert.ok(cache);
		assert.equal(asText(cache.with["main-build"]), "true");
		assert.equal(cache.with["turbo-token"], undefined);
		assert.doesNotMatch(laneScript, /TURBO_TOKEN|TURBO_TEAM/u);
	});

	it("passes no build artifact between jobs", () => {
		assert.doesNotMatch(
			laneScript,
			/scripts-tests-dist|upload-artifact|download-artifact/u,
		);
	});

	it("fails closed in each shard when the two-commit build base is empty", () => {
		const root = mkdtempSync(join(tmpdir(), "hobo-scripts-build-"));
		try {
			git(root, "init", "-q", "-b", "main");
			const run = spawnSync("bash", [LANE_SCRIPT], {
				cwd: root,
				encoding: "utf8",
				env: {
					...process.env,
					EVENT_NAME: "pull_request",
					LANE_SHARD: "0",
					LANE_SHARDS: "4",
					LANE_TMP: root,
				},
			});
			assert.notEqual(run.status, 0);
			assert.notEqual(run.status, 78);
			assert.match(run.stderr, /build base is empty/u);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("never waits for the deps image", () => {
		assert.ok(!fabricJob("lanes").needs.includes("ci-deps-image"));
		assert.equal(lane.needs.docker, false);
	});

	for (const [changed, expected] of [
		[["scripts/ci/route-runner.mts"], "run=false"],
		[["scripts/test/route-runner.test.ts"], "run=true"],
		[["test/actions-policy.test.ts"], "run=false"],
		[[".github/workflows/hobo-ci.yml"], "run=true"],
		[["scripts/test/fixtures/a.json"], "run=true"],
		[["pnpm-lock.yaml"], "run=true"],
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

	for (const [file, text, expected] of [
		["scripts/lib/a.mts", "export const a = 2;\n", ["scripts/test/a.test.ts"]],
		[
			"deploy/workflows/w.yml",
			"on: pull_request\n",
			["scripts/test/w.test.ts"],
		],
		["scripts/test/b.test.ts", "y\n", ["scripts/test/b.test.ts"]],
	] as const)
		it(`runs only the scripts tests that ${file} reaches, on one shard`, () => {
			const { root, base } = importingRepository();
			try {
				writeFileSync(join(root, file), text);
				git(root, "commit", "-q", "-am", "change");
				const result = scopeOutput(root, base);
				assert.equal(result.status, 0, result.stdout);
				assert.match(result.stdout, /^shards=\[0\]$/mu);
				assert.deepEqual(result.selected, expected);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		});

	it("leaves no list and plans every shard when a change reaches the runner", () => {
		const { root, base } = importingRepository();
		try {
			writeFileSync(join(root, "vitest.config.ts"), "export default {};\n");
			git(root, "add", "-A");
			git(root, "commit", "-q", "-m", "change");
			const result = scopeOutput(root, base);
			assert.equal(result.status, 0);
			assert.match(result.stdout, /^shards=\[0, 1, 2, 3\]$/mu);
			assert.equal(result.selected, undefined);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("hands the selected list to the build filters and the test run", () => {
		assert.ok(
			laneScript.includes(
				'SCRIPTS_TESTS_LIST="$SELECTED_LIST" bash "$(dirname "${BASH_SOURCE[0]}")/scripts-tests.scope.sh"',
			),
		);
		assert.ok(
			laneScript.includes(
				'scripts/ci/scripts-test-imports.mts --shard="$SHARD/$SHARD_TOTAL" "${SELECTED[@]}"',
			),
		);
		assert.ok(
			laneScript.includes(
				'pnpm run test:scripts --shard="$SHARD/$SHARD_TOTAL" "${SELECTED[@]}"',
			),
		);
		assert.match(scopeScript, /diff --name-only --no-renames "\$BASE" HEAD/u);
	});

	it("re-verifies a fetched merge-group base in the scripts scope", () => {
		assert.match(scopeScript, /if ! git cat-file -e /u);
		assert.match(
			scopeScript,
			/git fetch --no-tags --depth=1 origin "\$MERGE_GROUP_BASE_SHA"\n\s+git cat-file -e /u,
		);
	});

	it("compares a pull request's merge commit with its first parent", () => {
		const { root, base } = repository(["docs/a.md"]);
		try {
			git(root, "checkout", "-q", "-b", "topic", base);
			mkdirSync(join(root, "scripts", "test"), { recursive: true });
			writeFileSync(join(root, "scripts", "test", "a.test.ts"), "x\n");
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
		const gate = fabricJob("pr-gate");
		assert.equal(gate.name, "PR impact gate");
		assert.deepEqual(gate.needs, [
			"relay-pr-gate",
			"route",
			"lanes",
			"lanes-privileged",
		]);
		const step = gate.steps.find(
			(entry) =>
				entry.name === "Require the route job and every planned lane bucket",
		);
		assert.ok(step);
		for (const [lanesAny, result, passes] of [
			["true", "success", true],
			["true", "failure", false],
			["true", "cancelled", false],
			["true", "skipped", false],
			["false", "skipped", true],
			["false", "failure", false],
		] as const) {
			const script: string = step.run;
			const outcome = spawnSync("bash", ["-c", script], {
				encoding: "utf8",
				env: {
					...process.env,
					ROUTE_RESULT: "success",
					LANES_ANY: lanesAny,
					LANES_RESULT: result,
					PRIVILEGED_ANY: "false",
					PRIVILEGED_RESULT: "skipped",
				},
			});
			assert.equal(outcome.status === 0, passes, `${lanesAny} ${result}`);
		}
	});

	it("skips the lane only for a verified local run that names scripts-tests", () => {
		assert.equal(planned([]), true);
		assert.equal(planned(["scripts-tests"]), false);
		assert.equal(
			planned([
				"pr_gate_plan",
				"pr_gate_validation",
				"workspace_tests",
				"pr_affected",
				"scripts-tests",
			]),
			false,
		);
		for (const jobsAttested of [["workspace_tests"], ["scripts-tests-extra"]])
			assert.equal(planned(jobsAttested), true, jobsAttested.join(","));
	});

	it("does not give merge-group jobs a second Boat route ask", () => {
		assert.equal(fabricText.includes("id: merge-group-boat"), false);
		assert.equal(fabricText.includes("merge-group-aux-runner"), false);
		assert.equal(/\n\s+route: boat\n/u.test(fabricText), false);
		assert.equal(fabricJob("lanes").runsOn, relayRunsOn("relay-lane"));
	});
});
