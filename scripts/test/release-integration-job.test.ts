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
import { dirname, join } from "node:path";
import { describe, it } from "vitest";
import {
	asList,
	asObject,
	asText,
	type JsonValue,
} from "../ci/attestation.mts";
import { loadLanes } from "../ci/ci-lanes.mts";
import { GIT_LOCATION_VARIABLES } from "../ci/local-attest.mts";
import {
	anyPathMatchesReleaseHoboFilters,
	loadReleasePathFilters,
} from "../lib/release-path-filters.mts";
import { workflowDocument } from "../lib/workflow-job-steps.mts";

for (const name of GIT_LOCATION_VARIABLES) delete process.env[name];

type Step = Readonly<{
	name: string;
	run: string;
	if: string;
	env: Readonly<Record<string, string>>;
}>;
type Job = Readonly<{
	if: string;
	needs: readonly string[];
	runsOn: string;
	timeout: number;
	with: Readonly<Record<string, string>>;
	shards: readonly number[];
	steps: readonly Step[];
}>;
type Workflow = Readonly<{
	text: string;
	document: ReturnType<typeof workflowDocument>;
}>;

const readWorkflow = (path: string): Workflow => {
	const text = readFileSync(path, "utf8");
	return { text, document: workflowDocument(text) };
};
const train = readWorkflow(".github/workflows/release-hobo.yml");
const fabric = readWorkflow("scripts/test/fixtures/legacy-hobo-fabric.yml");
const LANE = "scripts/ci/lanes/release-integration";
const laneScript = readFileSync(`${LANE}.sh`, "utf8");
const laneScopeScript = readFileSync(`${LANE}.scope.sh`, "utf8");
const lane = loadLanes("scripts/ci/lanes").find(
	(candidate) => candidate.id === "release-integration",
);

function step(value: JsonValue): Step {
	const source = asObject(value);
	return {
		name: asText(source?.name) ?? "",
		run: asText(source?.run) ?? "",
		if: asText(source?.if) ?? "",
		env: Object.fromEntries(
			Object.entries(asObject(source?.env) ?? {}).flatMap(([key, value]) => {
				const text = asText(value);
				return text === undefined ? [] : [[key, text]];
			}),
		),
	};
}

function job(workflow: Workflow, id: string): Job {
	const source = asObject(asObject(workflow.document.jobs)?.[id]);
	assert.ok(source, `missing ${id}`);
	const needs = asText(source.needs);
	return {
		if: asText(source.if) ?? "",
		needs:
			needs === undefined
				? (asList(source.needs) ?? []).flatMap((entry) => asText(entry) ?? [])
				: [needs],
		runsOn: asText(source["runs-on"]) ?? "",
		timeout: Number(source["timeout-minutes"]),
		with: Object.fromEntries(
			Object.entries(asObject(source.with) ?? {}).flatMap(([key, value]) => {
				const text = asText(value);
				return text === undefined ? [] : [[key, text]];
			}),
		),
		shards: (
			asList(asObject(asObject(source.strategy)?.matrix)?.shard) ?? []
		).map((value) => Number(value)),
		steps: (asList(source.steps) ?? []).map(step),
	};
}

function namedStep(entry: Job, name: string): Step {
	const found = entry.steps.find((candidate) => candidate.name === name);
	assert.ok(found, `missing step ${name}`);
	return found;
}

function triggers(workflow: Workflow): Readonly<Record<string, JsonValue>> {
	const value = asObject(workflow.document.on);
	assert.ok(value, "missing triggers");
	return value;
}

const suites = [
	"apps/cli/vitest.release-integration.config.ts",
	"apps/cli/test/support/release-integration-test-files.ts",
	"apps/cli/test/cd-proof-sources-release.test.ts",
	"apps/cli/test/release-integration-lane.test.ts",
	"apps/cli/test/vercel-project.test.ts",
	"apps/cli/test/evals/ceremony-explorer.eval.test.ts",
	"apps/cli/test/evals/ceremony-explorer-expired.eval.test.ts",
	"apps/cli/test/evals/ceremony-explorer-healthy.eval.test.ts",
	"apps/cli/test/evals/ceremony-explorer-unavailable.eval.test.ts",
	"apps/cli/test/evals/support/ceremony-explorer.ts",
	"apps/cli/test/cd-runner-fleet-delivery.test.ts",
	"apps/cli/test/cd-md-examples.test.ts",
];

function git(cwd: string, ...args: string[]): string {
	const run = spawnSync("git", args, { cwd, encoding: "utf8" });
	assert.equal(run.status, 0, run.stderr);
	return run.stdout.trim();
}

function copy(root: string, path: string, contents?: string): void {
	const target = join(root, path);
	mkdirSync(dirname(target), { recursive: true });
	writeFileSync(target, contents ?? readFileSync(path, "utf8"));
}

function scopeRepository(changed = "README.md") {
	const root = mkdtempSync(join(tmpdir(), "hobo-release-scope-"));
	git(root, "init", "-q", "-b", "main");
	git(root, "config", "user.email", "test@example.invalid");
	git(root, "config", "user.name", "test");
	git(root, "config", "commit.gpgsign", "false");
	for (const path of [
		"scripts/ci/job-scope.mts",
		"scripts/ci/affected-lanes.mts",
		"scripts/lib/read-stdin.mts",
		"scripts/lib/workspace-packages.mts",
		`${LANE}.scope.sh`,
	])
		copy(root, path);
	copy(
		root,
		"pnpm-workspace.yaml",
		'packages:\n  - "packages/internal/*/*"\n  - "apps/*"\n',
	);
	copy(root, "apps/cli/package.json", '{"name":"@hobo/cli"}\n');
	for (const path of [
		`${LANE}.sh`,
		`${LANE}.json`,
		"scripts/test/release-integration-job.test.ts",
		...suites,
	])
		copy(root, path, "\n");
	copy(root, "apps/cli/test/support/release-integration-test-files.ts");
	writeFileSync(join(root, "README.md"), "base\n");
	git(root, "add", "-A");
	git(root, "commit", "-q", "-m", "base");
	const base = git(root, "rev-parse", "HEAD");
	const target = join(root, changed);
	writeFileSync(
		target,
		changed.endsWith("release-integration-test-files.ts")
			? `${readFileSync(target, "utf8")}\nexport const changed = true;\n`
			: "changed\n",
	);
	git(root, "add", "-A");
	git(root, "commit", "-q", "-m", "change");
	return { root, base };
}

function runScope(root: string, base: string | undefined) {
	const env: NodeJS.ProcessEnv = { ...process.env };
	delete env.CI_BASE;
	if (base !== undefined) env.CI_BASE = base;
	return spawnSync("bash", [`${LANE}.scope.sh`], {
		cwd: root,
		encoding: "utf8",
		env,
	});
}

function withScope(
	changed: string,
	check: (root: string, base: string) => void,
): void {
	const { root, base } = scopeRepository(changed);
	try {
		check(root, base);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

describe("release integration pull-request and merge-queue lane", () => {
	it("runs for pull requests and merge groups without path filters", () => {
		assert.ok(lane, "missing lane release-integration");
		assert.deepEqual(lane.events, [
			"pull_request",
			"merge_group",
			"merge_group_reused",
		]);
		assert.equal(lane.paths, undefined);
		assert.equal(lane.privileged, null);
		assert.equal(lane.jobs, undefined);
		assert.ok(!existsSync(".github/workflows/release-hobo-pr.yml"));
		for (const event of ["pull_request", "merge_group"])
			assert.ok(!Object.hasOwn(triggers(train), event), event);
	});

	it("runs one candidate project after one build", () => {
		assert.ok(lane);
		assert.equal(lane.shards, 1);
		assert.equal(lane.timeout_minutes, 20);
		assert.equal(lane.turbo, true);
		assert.equal(lane.needs.install, true);
		const build = laneScript.indexOf(
			"timeout 12m pnpm exec turbo run build --filter=@hobo/cli...",
		);
		const suite = laneScript.indexOf(
			"timeout 6m pnpm --filter @hobo/cli exec vitest run --config vitest.release-integration.config.ts",
		);
		assert.ok(build > -1, "the lane builds @hobo/cli and its dependencies");
		assert.ok(suite > build, "the suites run after the build");
		const run = laneScript.slice(suite).split("\n").slice(0, 2).join("\n");
		assert.doesNotMatch(run, /turbo|run test:release-integration/u);
		assert.match(run, /--project release-candidate/u);
		assert.doesNotMatch(
			laneScript,
			/--shard|strategy\.job-index|passWithNoTests/u,
		);
	});

	it("tests and packages one build of the selected release revision", () => {
		const entry = job(train, "release-hobo-cli");
		assert.equal(
			entry.runsOn,
			"${{ needs.relay-release-hobo-cli.outputs.runner }}",
		);
		assert.deepEqual(entry.shards, []);
		const identity = namedStep(entry, "Verify the release checkout");
		const build = namedStep(
			entry,
			"Build the hobo CLI (release Freight through hobo deploy)",
		);
		const suite = namedStep(entry, "HoBo slow integration suites");
		const pack = namedStep(
			entry,
			"Pack the built hobo CLI (digest + revision)",
		);
		assert.equal(
			build.run,
			"node --no-warnings scripts/ci/build-release-cli.mts",
		);
		assert.equal(
			suite.run,
			"pnpm --filter @hobo/cli exec vitest run --config vitest.release-integration.config.ts --project release-candidate",
		);
		for (const [before, after] of [
			[identity, build],
			[build, suite],
			[suite, pack],
		] as const)
			assert.ok(entry.steps.indexOf(before) < entry.steps.indexOf(after));
		const actual = git(".", "rev-parse", "HEAD");
		const wrong = "0".repeat(40);
		for (const [checkout, trainSha, exit] of [
			[actual, actual, 0],
			[actual, "", 0],
			[actual, wrong, 1],
			[wrong, "", 1],
		] as const) {
			const run = spawnSync("bash", ["-c", identity.run], {
				env: { ...process.env, GITHUB_SHA: checkout, TRAIN_SHA: trainSha },
				encoding: "utf8",
			});
			assert.equal(run.status, exit, run.stderr);
		}
		for (const id of [
			"relay-release-npm",
			"relay-release-publish",
			"relay-release-service-images",
		])
			assert.match(
				job(train, id).if,
				/needs\.release-hobo-cli\.result == 'success'/u,
			);
		assert.throws(() => job(train, "release-hobo-integration"));
	});

	it("admits candidate tests only for production package and image releases", () => {
		const suite = namedStep(
			job(train, "release-hobo-cli"),
			"HoBo slow integration suites",
		);
		assert.match(
			suite.if,
			/needs\.release-main-train-gate\.outputs\.run == 'true'/u,
		);
		assert.match(suite.if, /inputs\.push_images/u);
		assert.doesNotMatch(suite.if, /publish_pages|pull_request|merge_group/u);
		const push = asObject(triggers(train).push);
		assert.equal(push?.branches, undefined);
		assert.deepEqual(asList(push?.tags), ["sdk-v*", "cli-v*"]);
		assert.doesNotMatch(laneScript, /TURBO_TOKEN|TURBO_TEAM|remote:rw/u);
		assert.doesNotMatch(train.text, /secrets\.TURBO_TOKEN/u);
	});

	it("does not duplicate release-hobo-integration inside Fabric", () => {
		assert.throws(() => job(fabric, "release-hobo-integration"));
		const gate = job(fabric, "pr-gate");
		assert.ok(!gate.needs.includes("release-hobo-integration"));
		assert.deepEqual(gate.needs, [
			"relay-pr-gate",
			"route",
			"lanes",
			"lanes-privileged",
		]);
	});

	it("includes the lane, scope implementation and every suite in the release path filters", () => {
		const filters = loadReleasePathFilters(".");
		for (const path of [
			`${LANE}.sh`,
			`${LANE}.scope.sh`,
			`${LANE}.json`,
			"scripts/ci/job-scope.mts",
			"scripts/test/release-integration-job.test.ts",
			...suites,
		])
			assert.ok(anyPathMatchesReleaseHoboFilters([path], filters), path);
	});

	it("runs the release lanes for OCI registry provider changes", () => {
		const filters = loadReleasePathFilters(".");
		for (const path of [
			"packages/internal/providers/cloud/oci-registry/src/resolver.ts",
			"packages/internal/providers/cloud/oci-registry/test/resolver.test.ts",
		])
			assert.ok(anyPathMatchesReleaseHoboFilters([path], filters), path);
	});

	it("scopes once before running the candidate project", () => {
		assert.doesNotMatch(laneScript, /release-integration\.scope\.sh/u);
		for (const path of [
			`${LANE}.sh`,
			`${LANE}.scope.sh`,
			`${LANE}.json`,
			...suites.slice(0, 2),
		])
			assert.ok(laneScopeScript.includes(`    ${path}`), path);
		withScope("README.md", (root, base) => {
			const run = runScope(root, base);
			assert.equal(run.status, 78, run.stderr);
			assert.match(run.stdout, /does not reach the slow integration suites/u);
		});
		for (const changed of [
			"apps/cli/test/vercel-project.test.ts",
			"apps/cli/test/support/release-integration-test-files.ts",
			`${LANE}.sh`,
		])
			withScope(changed, (root, base) => {
				const run = runScope(root, base);
				assert.equal(run.status, 0, `${changed}: ${run.stderr}`);
			});
	});

	it("runs the lane when the base is missing or unreachable", () => {
		withScope("README.md", (root) => {
			for (const base of [undefined, "", "a".repeat(40)]) {
				const run = runScope(root, base);
				assert.equal(run.status, 0, `${base}: ${run.stderr}`);
			}
		});
	});

	it("fails the PR impact gate unless every planned bucket succeeds", () => {
		const gate = namedStep(
			job(fabric, "pr-gate"),
			"Require the route job and every planned lane bucket",
		);
		const run = (env: Record<string, string>) =>
			spawnSync("bash", ["-c", gate.run], {
				encoding: "utf8",
				env: { ...process.env, ...env },
			}).status === 0;
		for (const result of ["success", "failure", "cancelled", "skipped", ""])
			assert.equal(
				run({
					ROUTE_RESULT: "success",
					LANES_ANY: "true",
					LANES_RESULT: result,
					PRIVILEGED_ANY: "false",
					PRIVILEGED_RESULT: "skipped",
				}),
				result === "success",
				result,
			);
		assert.equal(
			run({
				ROUTE_RESULT: "failure",
				LANES_ANY: "false",
				LANES_RESULT: "skipped",
				PRIVILEGED_ANY: "false",
				PRIVILEGED_RESULT: "skipped",
			}),
			false,
		);
	});
});
