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
import { HOSTED_RELAY_LABELS } from "../checks/lint-actions.ts";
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

const readWorkflow = (name: string): Workflow => {
	const text = readFileSync(`.github/workflows/${name}`, "utf8");
	return { text, document: workflowDocument(text) };
};
const train = readWorkflow("release-hobo.yml");
const fabric = readWorkflow("hobo-ci.yml");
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

const laneBuildDependencies = (
	asList(
		asObject(
			asObject(
				asObject(JSON.parse(readFileSync("turbo.json", "utf8")))?.tasks,
			)?.["@hobo/cli#test:release-integration"],
		)?.dependsOn,
	) ?? []
).flatMap((entry) => {
	const text = asText(entry);
	return text?.endsWith("#build") ? [text.slice(0, -"#build".length)] : [];
});

const suites = [
	"apps/cli/vitest.release-integration.config.ts",
	"apps/cli/test/support/release-integration-test-files.ts",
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
		'packages:\n  - "packages/*/*"\n  - "apps/*"\n',
	);
	copy(root, "apps/cli/package.json", '{"name":"@hobo/cli"}\n');
	for (const path of [
		`${LANE}.sh`,
		`${LANE}.json`,
		"scripts/test/release-integration-job.test.ts",
		...suites,
	])
		copy(root, path, "\n");
	writeFileSync(join(root, "README.md"), "base\n");
	git(root, "add", "-A");
	git(root, "commit", "-q", "-m", "base");
	const base = git(root, "rev-parse", "HEAD");
	writeFileSync(join(root, changed), "changed\n");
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

	it("runs four shards with one-based indexes derived in bash", () => {
		assert.ok(lane);
		assert.equal(lane.shards, 4);
		assert.equal(lane.timeout_minutes, 20);
		assert.equal(lane.turbo, true);
		assert.equal(lane.needs.install, true);
		const build = laneScript.indexOf(
			"timeout 12m pnpm exec turbo run build --filter=@hobo/cli...",
		);
		const suite = laneScript.indexOf(
			"timeout 6m pnpm --filter @hobo/cli run test:release-integration",
		);
		assert.ok(build > -1, "the lane builds @hobo/cli and its dependencies");
		assert.ok(suite > build, "the suites run after the build");
		for (const dependency of laneBuildDependencies)
			assert.ok(
				laneScript.slice(build, suite).includes(`--filter=${dependency}...`),
				dependency,
			);
		const run = laneScript.slice(suite).split("\n").slice(0, 2).join("\n");
		assert.doesNotMatch(run, /turbo/u);
		assert.match(
			run,
			/--shard="\$\(\( \$\{LANE_SHARD:-0\} \+ 1 \)\)\/\$\{LANE_SHARDS:-1\}"/u,
		);
		assert.doesNotMatch(laneScript, /strategy\.job-index|passWithNoTests/u);
		const shard = spawnSync(
			"bash",
			["-c", 'echo "$(( ${LANE_SHARD:-0} + 1 ))/${LANE_SHARDS:-1}"'],
			{
				encoding: "utf8",
				env: { ...process.env, LANE_SHARD: "3", LANE_SHARDS: "4" },
			},
		);
		assert.equal(shard.stdout.trim(), "4/4");
	});

	it("runs the train's own unsharded job on its relayed runner with the same build and suite steps", () => {
		const entry = job(train, "release-hobo-integration");
		assert.equal(
			entry.runsOn,
			"${{ needs.relay-release-hobo-integration.outputs.runner }}",
		);
		assert.equal(
			entry.if,
			"${{ !cancelled() && needs.relay-release-hobo-integration.result == 'success' }}",
		);
		assert.equal(entry.needs[0], "relay-release-hobo-integration");
		assert.deepEqual(
			job(train, "relay-release-hobo-integration").with,
			Object.fromEntries(HOSTED_RELAY_LABELS),
		);
		assert.equal(entry.timeout, 40);
		assert.deepEqual(entry.shards, []);
		const build = namedStep(entry, "Build HoBo integration dependencies");
		assert.match(build.run, /turbo run build --filter=@hobo\/cli\.\.\./u);
		for (const dependency of laneBuildDependencies)
			assert.ok(build.run.includes(`--filter=${dependency}...`), dependency);
		const suite = namedStep(entry, "HoBo slow integration suites");
		assert.ok(entry.steps.indexOf(build) < entry.steps.indexOf(suite));
		assert.equal(
			suite.run,
			"pnpm --filter @hobo/cli run test:release-integration",
		);
		assert.doesNotMatch(suite.run, /turbo/u);
		assert.equal(suite.env.SHARD_INDEX, undefined);
		assert.doesNotMatch(
			suite.run,
			/--shard|SHARD_INDEX|strategy\.job-index|passWithNoTests/u,
		);
	});

	it("starts the train lane on tags and release trains, never on pull requests, merge groups or branch pushes", () => {
		const entry = job(train, "relay-release-hobo-integration");
		assert.doesNotMatch(entry.if, /github\.event_name == 'pull_request'/u);
		assert.match(entry.if, /github\.event_name != 'merge_group'/u);
		assert.doesNotMatch(entry.if, /github\.event_name == 'push'/u);
		const push = asObject(triggers(train).push);
		assert.equal(push?.branches, undefined);
		assert.deepEqual(asList(push?.tags), ["sdk-v*", "cli-v*"]);
		assert.throws(() => job(train, "release-integration-measure-gate"));
	});

	it("withholds Turbo credentials from the lane and keeps them for the train's same-repository runs only", () => {
		assert.doesNotMatch(laneScript, /TURBO_TOKEN|TURBO_TEAM|remote:rw/u);
		const token =
			"turbo-token: ${{ (github.event_name == 'pull_request' && !github.event.pull_request.head.repo.fork) && secrets.TURBO_TOKEN || '' }}";
		const remote =
			"remote-mode: ${{ (github.event_name == 'pull_request' && !github.event.pull_request.head.repo.fork) && 'remote:rw' || 'remote:ro' }}";
		assert.ok(train.text.includes(token));
		assert.ok(train.text.includes(remote));
		assert.doesNotMatch(
			train.text,
			/github\.event\.pull_request\.head\.repo\.fork && '' \|\| secrets\.TURBO_TOKEN/u,
		);
		assert.doesNotMatch(
			train.text,
			/github\.event\.pull_request\.head\.repo\.fork && 'remote:ro' \|\| 'remote:rw'/u,
		);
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
			"packages/providers/cloud/oci-registry/src/resolver.ts",
			"packages/providers/cloud/oci-registry/test/resolver.test.ts",
		])
			assert.ok(anyPathMatchesReleaseHoboFilters([path], filters), path);
	});

	it("scopes from the route base and skips only a successfully computed out-of-scope diff", () => {
		assert.match(
			laneScript,
			/^bash scripts\/ci\/lanes\/release-integration\.scope\.sh \|\| exit \$\?$/mu,
		);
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
