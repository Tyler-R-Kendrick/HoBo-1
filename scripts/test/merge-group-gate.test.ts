import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import {
	type Lane,
	loadLanes,
	parseLane,
	plan,
	shellScope,
} from "../ci/ci-lanes.mts";
import { GIT_LOCATION_VARIABLES } from "../ci/local-attest.mts";
import { BUILT_PACKAGES } from "../ci/state-machine-scope.mts";
import { testRunner } from "./support/test-runner.ts";

const { describe, it } = await testRunner();

// Git sets GIT_DIR, GIT_INDEX_FILE and the like for the hooks it runs. These
// tests run from pre-commit too, and every git command they start (their own
// or a script's) must act on its own repository, never the one being committed.
for (const name of GIT_LOCATION_VARIABLES)
	Reflect.deleteProperty(process.env, name);

const workflow = readFileSync(
	"scripts/test/fixtures/legacy-hobo-fabric.yml",
	"utf8",
);
const cacheAction = readFileSync(
	".github/actions/turbo-cache/action.yml",
	"utf8",
);
const lanesDir = join(process.cwd(), "scripts/ci/lanes");
const lanes = loadLanes(lanesDir);

const laneBucket = readFileSync(".github/workflows/lane-bucket.yml", "utf8");

function job(name: string, text = workflow): string {
	const lines = text.split("\n");
	const start = lines.indexOf(`  ${name}:`);
	assert.ok(start >= 0, `missing job ${name}`);
	const rest = lines.slice(start + 1);
	const end = rest.findIndex((line) => /^ {2}[A-Za-z0-9_-]+:$/u.test(line));
	return rest.slice(0, end < 0 ? rest.length : end).join("\n");
}

function relayed(name: string): string {
	const routed = job(name);
	const relay = `relay-${name}`;
	const relayJob = job(relay);
	const gate = /^ {4}if: .*\balways\(\)/mu.test(relayJob);
	assert.match(routed, new RegExp(`^ {4}needs: \\[${relay}[,\\]]`, "mu"));
	for (const line of [
		gate
			? `    if: \${{ !cancelled() && needs.${relay}.result != 'skipped' }}`
			: `    if: \${{ !cancelled() && needs.${relay}.result == 'success' }}`,
		`    runs-on: \${{ needs.${relay}.outputs.runner }}`,
	])
		assert.ok(
			routed.split("\n").includes(line),
			`${name} must use its relay's runner and the correct gate condition`,
		);
	return relayJob;
}

function shellForStep(block: string, name: string): string {
	const start = block.indexOf(`      - name: ${name}\n`);
	assert.ok(start >= 0, `missing step ${name}`);
	const step = block.slice(start);
	const match = step.match(
		/\n {8}run: (?:&classify-interruption )?\|\n((?: {10}[^\n]*\n?)+)/u,
	);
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

function laneFile(name: string): string {
	return join(lanesDir, name);
}

function laneShell(id: string): string {
	return readFileSync(laneFile(`${id}.sh`), "utf8");
}

function laneScope(id: string): string {
	return readFileSync(laneFile(`${id}.scope.sh`), "utf8");
}

function laneSpec(id: string): Lane {
	return parseLane(
		readFileSync(laneFile(`${id}.json`), "utf8"),
		laneFile(`${id}.json`),
	);
}

function plannedLanes(
	event: string,
	attestedJobs: readonly string[] = [],
): ReadonlySet<string> {
	const result = plan({
		lanes,
		event,
		changed: null,
		attestedJobs,
		scope: () => ({ needed: true, reason: "" }),
		targetSeconds: 240,
		maxBuckets: 3,
		cpus: 4,
	});
	return new Set(result.planned.map((run) => run.split(":")[0] ?? run));
}

function stub(directory: string, name: string, body: string): void {
	writeFileSync(join(directory, name), `#!/usr/bin/env bash\n${body}\n`, {
		mode: 0o755,
	});
}

function withDirectory<T>(prefix: string, use: (directory: string) => T): T {
	const directory = mkdtempSync(join(tmpdir(), prefix));
	try {
		return use(directory);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

const gitIdentity = {
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_SYSTEM: "/dev/null",
	GIT_AUTHOR_NAME: "Dana Contributor",
	GIT_AUTHOR_EMAIL: "dana@example.com",
	GIT_COMMITTER_NAME: "Dana Contributor",
	GIT_COMMITTER_EMAIL: "dana@example.com",
};

function twoCommitRepository(directory: string): string {
	const env = { ...process.env, ...gitIdentity };
	const git = (...args: string[]): string => {
		const run = spawnSync("git", args, {
			cwd: directory,
			env,
			encoding: "utf8",
		});
		assert.equal(run.status, 0, `git ${args.join(" ")}: ${run.stderr}`);
		return run.stdout.trim();
	};
	git("init", "--quiet", "--initial-branch=main");
	git("commit", "--quiet", "--allow-empty", "-m", "base");
	const base = git("rev-parse", "HEAD");
	writeFileSync(join(directory, "changed.txt"), "x\n");
	git("add", "changed.txt");
	git("commit", "--quiet", "-m", "head");
	return base;
}

const gateLanes = [
	"pr-gate-validation",
	"workspace-tests",
	"pr-affected",
] as const;
const gate = job("pr-gate");
const gateScript = shellForStep(
	gate,
	"Require the route job and every planned lane bucket",
);
const routePlan = shellForStep(job("route"), "Plan the lanes");

function runRoutePlan(
	env: Readonly<{ [name: string]: string }>,
): Readonly<{ event: string; attested: string }> {
	return withDirectory("hobo-route-plan-", (directory) => {
		const args = join(directory, "args");
		stub(directory, "node", `printf '%s\\n' "$@" > ${JSON.stringify(args)}`);
		const run = spawnSync("bash", ["-c", routePlan], {
			encoding: "utf8",
			env: {
				...process.env,
				PATH: `${directory}:${process.env.PATH ?? ""}`,
				CI_BASE: "a".repeat(40),
				...env,
			},
		});
		assert.equal(run.status, 0, run.stderr);
		const lines = readFileSync(args, "utf8").split("\n");
		assert.ok(lines.includes("scripts/ci/ci-lanes.mts"));
		assert.ok(lines.includes("plan"));
		const value = (flag: string) => {
			const line = lines.find((entry) => entry.startsWith(`--${flag}=`));
			assert.ok(line !== undefined, `missing --${flag}`);
			return line.slice(flag.length + 3);
		};
		assert.equal(value("base"), "a".repeat(40));
		assert.ok(!lines.some((entry) => /^--(?:docker-)?runner=/u.test(entry)));
		return { event: value("event"), attested: value("attested-jobs") };
	});
}

describe("merge-group required gate", () => {
	it("publishes shared formal build evidence only after the checked build succeeds", () => {
		withDirectory("hobo-formal-shared-build-", (directory) => {
			const trace = join(directory, "trace");
			const selection = join(directory, "skills");
			writeFileSync(selection, "verify-ci-impact-gate\n");
			stub(directory, "python3", "exit 0");
			stub(directory, "mise", "command -v python3");
			stub(directory, "timeout", 'shift; exec "$@"');
			stub(directory, "node", "echo /dev/null");
			stub(
				directory,
				"pnpm",
				`
if [ "$1" = exec ]; then
  printf '%s\\n' "$*" >>"$TRACE"
  exit "$BUILD_RESULT"
fi
printf 'ready %s\\n' "$HOBO_FORMAL_BUILT_PACKAGES" >>"$TRACE"`,
			);
			fc.assert(
				fc.property(fc.constantFrom(0, 1, 3, 99), (status) => {
					writeFileSync(trace, "");
					const ran = spawnSync(
						"bash",
						[laneFile("state-machine-verification.sh")],
						{
							encoding: "utf8",
							env: {
								...process.env,
								BUILD_RESULT: String(status),
								LANE_SHARD: "0",
								LANE_SHARDS: "1",
								STATE_MACHINE_PLAN: selection,
								PATH: `${directory}:${process.env.PATH ?? ""}`,
								TRACE: trace,
							},
						},
					);
					assert.equal(ran.status, status, ran.stderr);
					const [build, ready, extra] = readFileSync(trace, "utf8")
						.trim()
						.split("\n");
					assert.match(build ?? "", /^exec turbo run build /u);
					if (status === 0) {
						assert.ok(ready);
						assert.ok(ready.startsWith("ready "));
						const built = (build ?? "")
							.split(" ")
							.filter((arg) => arg.startsWith("--filter="))
							.map((arg) => arg.slice("--filter=".length));
						assert.deepEqual(ready.slice("ready ".length).split(" "), built);
						assert.deepEqual([...built].sort(), [...BUILT_PACKAGES].sort());
					} else assert.equal(ready, undefined);
					assert.equal(extra, undefined);
				}),
				{ numRuns: 12 },
			);
		});
	});

	it("requires a fresh build for packages without shared formal build evidence", () => {
		withDirectory("hobo-formal-build-helper-", (directory) => {
			const trace = join(directory, "trace");
			stub(
				directory,
				"pnpm",
				'printf "%s\\n" "$*" >>"$TRACE"; exit "$BUILD_RESULT"',
			);
			fc.assert(
				fc.property(
					fc.array(
						fc.constantFrom("@hobo/ci-core", "@hobo/cli", "@hobo/cli-extra"),
					),
					fc.boolean(),
					(names, fails) => {
						writeFileSync(trace, "");
						const run = spawnSync(
							process.execPath,
							[
								"--no-warnings",
								"--input-type=module",
								"-e",
								'import { ensureFormalBuild } from "./scripts/lib/ensure-formal-build.mts"; ensureFormalBuild("@hobo/cli"); console.log("verify");',
							],
							{
								encoding: "utf8",
								env: {
									...process.env,
									BUILD_RESULT: fails ? "9" : "0",
									HOBO_FORMAL_BUILT_PACKAGES: names.join(" "),
									PATH: `${directory}:${process.env.PATH ?? ""}`,
									TRACE: trace,
								},
							},
						);
						const reusable = names.includes("@hobo/cli");
						assert.equal(run.status, !reusable && fails ? 9 : 0, run.stderr);
						assert.equal(run.stdout.trim(), !reusable && fails ? "" : "verify");
						assert.equal(
							readFileSync(trace, "utf8").trim(),
							reusable
								? ""
								: "exec turbo run build --filter=@hobo/cli --concurrency=2",
						);
					},
				),
				{ numRuns: 18 },
			);
		});
	});

	it("offers state-machine verification only on demand", () => {
		const verification = laneSpec("state-machine-verification");
		const shell = laneShell("state-machine-verification");
		assert.match(
			shell,
			/^timeout 20m pnpm run verify:state-machines -- "--jobs=\$\(nproc\)" "--shard=\$\{SHARD\}\/\$\{SHARD_TOTAL\}" "\$\{selected\[@\]\}"$/mu,
		);
		assert.match(shell, /^skills_file="\$\{STATE_MACHINE_PLAN:-\}"$/mu);
		assert.match(shell, /^read -r -a selected < "\$skills_file"$/mu);
		const scope = laneScope("state-machine-verification");
		assert.match(scope, /--skills-out="\$skills_file"/u);
		assert.match(
			scope,
			/if \[\[ "\$selected" =~ \^verify-\[a-z0-9-\]\+\(\\ verify-\[a-z0-9-\]\+\)\*\$ \]\]; then skills="\$selected"; fi/u,
		);
		assert.match(scope, /^\techo "shards=\[\$\{shards\}\]"$/mu);
		assert.match(
			shell,
			/^SHARD="\$\{LANE_SHARD:\?LANE_SHARD is required\}"$/mu,
		);
		assert.match(
			shell,
			/^SHARD_TOTAL="\$\{LANE_SHARDS:\?LANE_SHARDS is required\}"$/mu,
		);
		assert.match(
			shell,
			/^\tSTATE_MACHINE_SKILLS_OUT="\$skills_file" bash "\$\(dirname "\$\{BASH_SOURCE\[0\]\}"\)\/state-machine-verification\.scope\.sh"$/mu,
		);
		assert.equal(verification.shards, 3);
		assert.doesNotMatch(shell, /FORMAL_SHARD/u);
		assert.match(
			shell,
			/timeout 10m node --no-warnings scripts\/ci\/prefetch-formal-verification-tools\.mts/u,
		);
		assert.match(shell, /^export FORMAL_MODEL_TIMEOUT_SEC=600$/mu);
		assert.match(shell, /^export FORMAL_SKILL_TIMEOUT_SEC=900$/mu);
		assert.match(
			shell,
			/--concurrency="\$\{HOBO_TURBO_BUILD_CONCURRENCY:-100%\}"/u,
		);
		assert.doesNotMatch(shell, /--concurrency=1\b/u);
		assert.ok(10 + 20 < verification.timeout_minutes);
		assert.deepEqual(verification.events, ["workflow_dispatch"]);
		for (const event of [
			"pull_request",
			"merge_group",
			"merge_group_reused",
			"push",
			"schedule",
		])
			assert.equal(plannedLanes(event).has(verification.id), false, event);
		assert.equal(plannedLanes("workflow_dispatch").has(verification.id), true);
	});

	it("selects only manual lanes for a manual workflow and keeps live security evidence in integration", () => {
		const manual = plannedLanes("workflow_dispatch");
		for (const id of [
			"cd-mutation",
			"dev-cold-loop-gate",
			"dev-env-docker-bootstrap",
			"dev-env-mise-bootstrap",
			"fleet-enrollment-scorecard",
			"pricing-models",
			"release-realize",
			"state-machine-verification",
		]) {
			assert.ok(manual.has(id), id);
			for (const event of [
				"pull_request",
				"merge_group",
				"merge_group_reused",
				"push",
				"schedule",
			])
				assert.ok(!plannedLanes(event).has(id), `${event}/${id}`);
		}
		for (const event of ["pull_request", "merge_group"])
			assert.ok(plannedLanes(event).has("secret-scan"), event);
		const fabric = readFileSync(".github/workflows/hobo-ci.yml", "utf8");
		assert.match(
			fabric,
			/summary="Result of PR impact gate\. Developer verification runs on demand\."/u,
		);
	});

	it("decides from the event's base whether state-machine verification is needed and keeps it on any doubt", () => {
		withDirectory("hobo-state-machine-scope-", (directory) => {
			const bin = join(directory, "bin");
			const repo = join(directory, "repo");
			mkdirSync(bin);
			mkdirSync(repo);
			const base = twoCommitRepository(repo);
			const asked = join(directory, "asked");
			stub(
				bin,
				"node",
				[
					'case "$*" in',
					`  *state-machine-scope.mts*) cat >/dev/null; echo asked >> ${JSON.stringify(asked)}; [ -z "\${ANSWER_FAIL:-}" ] || exit 1; printf '%s\\n' "$ANSWER" ;;`,
					"  *--main-gate*) cat >/dev/null; echo affected ;;",
					"  *affected-lanes.mts*) cat >/dev/null; echo --filter=./packages/x ;;",
					"esac",
				].join("\n"),
			);
			const unreachable = "0".repeat(40);
			type Case = Readonly<{
				event: string;
				ciBase: string;
				prBase: string;
				answer: string;
				fail: string;
				needed: boolean;
				consulted: boolean;
			}>;
			const cases: Case[] = [
				{
					event: "pull_request",
					ciBase: base,
					prBase: "",
					answer: "false",
					fail: "",
					needed: false,
					consulted: true,
				},
				{
					event: "pull_request",
					ciBase: base,
					prBase: "",
					answer: "true",
					fail: "",
					needed: true,
					consulted: true,
				},
				{
					event: "pull_request",
					ciBase: base,
					prBase: "",
					answer: "",
					fail: "",
					needed: true,
					consulted: true,
				},
				{
					event: "pull_request",
					ciBase: base,
					prBase: "",
					answer: "false",
					fail: "1",
					needed: true,
					consulted: true,
				},
				{
					event: "pull_request",
					ciBase: "",
					prBase: "",
					answer: "false",
					fail: "",
					needed: true,
					consulted: false,
				},
				{
					event: "pull_request",
					ciBase: "",
					prBase: unreachable,
					answer: "false",
					fail: "",
					needed: true,
					consulted: false,
				},
				{
					event: "merge_group",
					ciBase: base,
					prBase: "",
					answer: "false",
					fail: "",
					needed: false,
					consulted: true,
				},
				{
					event: "merge_group",
					ciBase: base,
					prBase: "",
					answer: "true",
					fail: "",
					needed: true,
					consulted: true,
				},
				{
					event: "merge_group",
					ciBase: "",
					prBase: "",
					answer: "false",
					fail: "",
					needed: true,
					consulted: false,
				},
				{
					event: "merge_group",
					ciBase: unreachable,
					prBase: "",
					answer: "false",
					fail: "",
					needed: true,
					consulted: false,
				},
			];
			for (const entry of cases) {
				rmSync(asked, { force: true });
				const run = spawnSync(
					"bash",
					[laneFile("state-machine-verification.scope.sh")],
					{
						cwd: repo,
						encoding: "utf8",
						env: {
							...process.env,
							...gitIdentity,
							PATH: `${bin}:${process.env.PATH ?? ""}`,
							EVENT_NAME: entry.event,
							CI_BASE: entry.ciBase,
							PR_BASE_SHA: entry.prBase,
							MERGE_GROUP_BASE_SHA: "",
							PROVEN_BASE: "",
							ANSWER: entry.answer,
							ANSWER_FAIL: entry.fail,
						},
					},
				);
				const label = JSON.stringify(entry);
				assert.equal(
					run.status,
					entry.needed ? 0 : 78,
					`${label}\n${run.stderr}`,
				);
				assert.match(
					run.stdout,
					new RegExp(`state-machine verification needed: ${entry.needed}`, "u"),
					label,
				);
				assert.equal(existsSync(asked), entry.consulted, label);
			}
		});
	});

	it("passes only when the route job succeeded and each lane bucket succeeded exactly when planned", {
		timeout: 60_000,
	}, () => {
		const statuses = [
			"success",
			"failure",
			"cancelled",
			"skipped",
			"timed_out",
			"",
		];
		const flags = ["true", "false", "TRUE", ""];
		type Case = Readonly<{
			route: string;
			lanesAny: string;
			lanesResult: string;
			privilegedAny: string;
			privilegedResult: string;
		}>;
		const cases: Case[] = [];
		for (const route of statuses)
			for (const lanesAny of flags)
				for (const lanesResult of statuses)
					for (const privilegedAny of flags)
						for (const privilegedResult of statuses)
							cases.push({
								route,
								lanesAny,
								lanesResult,
								privilegedAny,
								privilegedResult,
							});
		const quote = (text: string) => `'${text}'`;
		const driver = [
			"gate() {",
			'  ( export ROUTE_RESULT="$1" LANES_ANY="$2" LANES_RESULT="$3" PRIVILEGED_ANY="$4" PRIVILEGED_RESULT="$5"',
			gateScript,
			"  ) >/dev/null 2>&1",
			"  echo $?",
			"}",
			...cases.map(
				(entry) =>
					`gate ${[entry.route, entry.lanesAny, entry.lanesResult, entry.privilegedAny, entry.privilegedResult].map(quote).join(" ")}`,
			),
		].join("\n");
		withDirectory("hobo-gate-table-", (directory) => {
			writeFileSync(join(directory, "table.sh"), driver);
			const run = spawnSync("bash", [join(directory, "table.sh")], {
				encoding: "utf8",
				maxBuffer: 64 * 1024 * 1024,
			});
			assert.equal(run.status, 0, run.stderr);
			const exits = run.stdout.trim().split("\n");
			assert.equal(exits.length, cases.length);
			const bucket = (planned: string, result: string) =>
				(planned === "true" && result === "success") ||
				(planned === "false" && result === "skipped");
			let acceptedSkips = 0;
			for (const [index, entry] of cases.entries()) {
				const expected =
					entry.route === "success" &&
					bucket(entry.lanesAny, entry.lanesResult) &&
					bucket(entry.privilegedAny, entry.privilegedResult);
				const accepted = exits[index] === "0";
				assert.equal(accepted, expected, JSON.stringify(entry));
				const results = [
					entry.route,
					entry.lanesResult,
					entry.privilegedResult,
				];
				if (
					results.some(
						(result) =>
							result === "failure" ||
							result === "cancelled" ||
							result === "timed_out",
					)
				)
					assert.equal(accepted, false, JSON.stringify(entry));
				if (accepted && results.includes("skipped")) acceptedSkips += 1;
			}
			assert.ok(acceptedSkips > 0);
		});
	});

	it("rejects a fully skipped run even for a draft", () => {
		const skipped = {
			ROUTE_RESULT: "skipped",
			LANES_ANY: "",
			LANES_RESULT: "skipped",
			PRIVILEGED_ANY: "",
			PRIVILEGED_RESULT: "skipped",
		};
		const run = (
			event: string,
			draft: string,
			extra: Readonly<{ [name: string]: string }> = {},
		) =>
			spawnSync("bash", ["-c", gateScript], {
				encoding: "utf8",
				env: {
					...process.env,
					...skipped,
					EVENT_NAME: event,
					PULL_REQUEST_DRAFT: draft,
					...extra,
				},
			});
		for (const draft of ["true", "false", ""]) {
			const rejected = run("pull_request", draft);
			assert.notEqual(rejected.status, 0, draft);
			assert.match(rejected.stderr, /Route runners did not succeed: skipped/u);
		}
		const failedRoute = run("pull_request", "true", {
			ROUTE_RESULT: "failure",
		});
		assert.notEqual(failedRoute.status, 0);
		assert.match(failedRoute.stderr, /Route runners did not succeed: failure/u);
		const mergeGroup = run("merge_group", "true");
		assert.notEqual(mergeGroup.status, 0);
		assert.match(mergeGroup.stderr, /Route runners did not succeed: skipped/u);
		const unplanned = run("pull_request", "false", {
			ROUTE_RESULT: "success",
			LANES_ANY: "true",
		});
		assert.notEqual(unplanned.status, 0);
		assert.match(
			unplanned.stderr,
			/Lane buckets: planned=true result=skipped/u,
		);
	});

	it("requires validation, every workspace shard and the PR package lanes", () => {
		const validation = laneSpec("pr-gate-validation");
		const validationShell = laneShell("pr-gate-validation");
		assert.deepEqual([...validation.events].sort(), [
			"merge_group",
			"pull_request",
		]);
		assert.match(
			validationShell,
			/^source "\$\(dirname "\$\{BASH_SOURCE\[0\]\}"\)\/lib\/bases\.sh"$/mu,
		);
		assert.match(validationShell, /^\tBASE="\$\(lane_pr_base\)"$/mu);
		assert.match(
			validationShell,
			/pnpm agent:check -- --promotion --base="\$BASE" --external-workspace-tests/u,
		);
		assert.match(validationShell, /^\tlane_merge_group_plan$/mu);
		assert.match(validationShell, /^\tSCOPE="\$MERGE_SCOPE"$/mu);
		assert.match(validationShell, /^\tBASE="\$MERGE_BASE"$/mu);
		const workspace = laneSpec("workspace-tests");
		assert.equal(workspace.shards, 8);
		assert.deepEqual([...workspace.events].sort(), [
			"merge_group",
			"pull_request",
		]);
		assert.match(
			laneShell("workspace-tests"),
			/scripts\/ci\/dependent-tests\.mts/u,
		);
		const affected = laneSpec("pr-affected");
		assert.deepEqual(affected.events, ["pull_request"]);
		const impact = laneShell("pr-affected");
		assert.ok(impact.includes("checks=(lint test:unit)"));
		assert.ok(
			impact.includes('turbo run lint test:unit "${FILTERS[@]}" --dry=json'),
		);
		assert.ok(
			impact.includes(
				'turbo run build typecheck "${checks[@]}" test:schema test:contract:consumer',
			),
		);
		const pullRequest = plannedLanes("pull_request");
		for (const id of gateLanes) assert.ok(pullRequest.has(id), id);
		const mergeGroup = plannedLanes("merge_group");
		for (const id of gateLanes.filter((id) => id !== "pr-affected"))
			assert.ok(mergeGroup.has(id), id);
		assert.equal(mergeGroup.has("pr-affected"), false);
		const route = job("route");
		const routeUsesNodeBuiltinsOnly =
			"the route job plans with node builtins only, without dependency installation or Turbo tasks";
		assert.doesNotMatch(route, /pnpm-install\.mts/u, routeUsesNodeBuiltinsOnly);
		assert.doesNotMatch(route, /deps-layer\.mts/u, routeUsesNodeBuiltinsOnly);
		assert.doesNotMatch(route, /turbo-cache/u, routeUsesNodeBuiltinsOnly);
		assert.match(
			route,
			/lanes-buckets: \$\{\{ steps\.plan\.outputs\.buckets \|\| '\[\]' \}\}/u,
		);
		assert.match(
			route,
			/ci-base: \$\{\{ steps\.plan-base\.outputs\.base \}\}/u,
		);
		const buckets = job("lanes");
		assert.match(buckets, /^ {4}needs: \[route\]$/mu);
		assert.match(
			buckets,
			/^ {4}if: \$\{\{ !cancelled\(\) && needs\.route\.result == 'success' && needs\.route\.outputs\.lanes-any == 'true' \}\}$/mu,
		);
		assert.match(buckets, /fail-fast: false/u);
		assert.match(
			buckets,
			/bucket: \$\{\{ fromJSON\(needs\.route\.outputs\.lanes-buckets\) \}\}/u,
		);
		assert.match(
			buckets,
			/^ {4}uses: \.\/\.github\/workflows\/lane-bucket\.yml$/mu,
		);
		assert.match(
			buckets,
			/^ {6}ci-base: \$\{\{ needs\.route\.outputs\.ci-base \}\}$/mu,
		);
		assert.match(
			job("lane", laneBucket),
			/^ {6}CI_BASE: \$\{\{ inputs\.ci-base \}\}$/mu,
		);
		assert.match(
			gate,
			/^ {4}needs: \[relay-pr-gate, route, lanes, lanes-privileged\]$/mu,
		);
		const gateRelay = relayed("pr-gate");
		assert.match(
			gateRelay,
			/^ {4}needs: \[route, lanes, lanes-privileged\]$/mu,
		);
		assert.equal(
			gateRelay.match(/^ {4}if: (.*)$/mu)?.[1],
			"${{ always() && (github.event_name == 'merge_group' || (github.event_name == 'pull_request' && github.event.pull_request.draft == false)) }}",
		);
		assert.match(gate, /ROUTE_RESULT: \$\{\{ needs\.route\.result \}\}/u);
		assert.match(gate, /LANES_RESULT: \$\{\{ needs\.lanes\.result \}\}/u);
		assert.match(
			gate,
			/PRIVILEGED_RESULT: \$\{\{ needs\.lanes-privileged\.result \}\}/u,
		);
		assert.match(
			gate,
			/LANES_ANY: \$\{\{ needs\.route\.outputs\.lanes-any \}\}/u,
		);
		assert.match(
			gate,
			/PRIVILEGED_ANY: \$\{\{ needs\.route\.outputs\.lanes-any-privileged \}\}/u,
		);
	});

	it("runs the planned shards, all eight when the plan is missing, and splits by the planned count", () => {
		const shell = laneShell("workspace-tests");
		assert.match(
			shell,
			/^SHARD="\$\{LANE_SHARD:\?LANE_SHARD is required\}"$/mu,
		);
		assert.match(
			shell,
			/^SHARD_TOTAL="\$\{LANE_SHARDS:\?LANE_SHARDS is required\}"$/mu,
		);
		assert.match(shell, /test_args=\("--shard=\$SHARD\/\$SHARD_TOTAL" --run/u);
		assert.match(
			shell,
			/test_args=\("--parallel-shards=\$WORKSPACE_SHARD_BATCH"\)/u,
		);
		assert.equal(shell.match(/"\$\{test_args\[@\]\}"/gu)?.length, 2);
		const chosen = plan({
			lanes: [laneSpec("workspace-tests")],
			event: "pull_request",
			changed: null,
			attestedJobs: [],
			scope: () => ({ needed: true, shards: [1, 3], reason: "" }),
			targetSeconds: 240,
			maxBuckets: 3,
			cpus: 4,
		});
		assert.deepEqual(chosen.planned, [
			"workspace-tests:1/2",
			"workspace-tests:3/2",
		]);
		withDirectory("hobo-workspace-scope-", (directory) => {
			const bin = join(directory, "bin");
			const repo = join(directory, "repo");
			mkdirSync(bin);
			mkdirSync(repo);
			const base = twoCommitRepository(repo);
			stub(
				bin,
				"node",
				[
					'case "$*" in',
					`  *dependent-tests.mts*) cat >/dev/null; printf '%b' "\${DESCRIBE:-}" >&2; printf '%s\\n' "$PLANNED"; exit "\${PLAN_EXIT:-0}" ;;`,
					"  *--main-gate*) cat >/dev/null; echo affected ;;",
					`  *affected-lanes.mts*) cat >/dev/null; printf '%s\\n' "$LANES" ;;`,
					"esac",
				].join("\n"),
			);
			const all = "shards=[0, 1, 2, 3, 4, 5, 6, 7]";
			const nothing =
				"dependent-tests: 0 whole suite(s), 0 subset(s), 0 vitest-sharded suite(s)\\n";
			for (const [
				event,
				ciBase,
				planned,
				exit,
				described,
				lanesOut,
				status,
				shards,
			] of [
				["pull_request", base, "[1, 3]", "0", "", "", 0, "shards=[1, 3]"],
				["pull_request", base, "[0, 9]", "0", "", "", 0, all],
				["pull_request", base, "[1]", "1", "", "", 0, all],
				["pull_request", base, "[2]", "0", nothing, "", 78, ""],
				["pull_request", "", "[1]", "0", "", "", 0, all],
				[
					"merge_group",
					base,
					"[4]",
					"0",
					"",
					"--filter=./packages/x",
					0,
					"shards=[4]",
				],
				["merge_group", base, "[4]", "0", "", "--filter=*", 0, all],
				["merge_group", "", "[4]", "0", "", "--filter=./packages/x", 0, all],
			] as const) {
				const run = spawnSync("bash", [laneFile("workspace-tests.scope.sh")], {
					cwd: repo,
					encoding: "utf8",
					env: {
						...process.env,
						...gitIdentity,
						PATH: `${bin}:${process.env.PATH ?? ""}`,
						EVENT_NAME: event,
						CI_BASE: ciBase,
						PR_BASE_SHA: "",
						MERGE_GROUP_BASE_SHA: "",
						PROVEN_BASE: "",
						PLANNED: planned,
						PLAN_EXIT: exit,
						DESCRIBE: described,
						LANES: lanesOut,
					},
				});
				const label = `${event} base=${ciBase !== ""} planned=${planned} exit=${exit} lanes=${lanesOut}`;
				assert.equal(run.status, status, `${label}\n${run.stderr}`);
				if (shards !== "")
					assert.equal(run.stdout.trim().split("\n").at(-1), shards, label);
			}
		});
	});

	it("leaves turbo concurrency to memory-env and gives each merge-group bucket its own save", () => {
		assert.doesNotMatch(
			laneShell("workspace-tests"),
			/HOBO_TURBO_CONCURRENCY=/u,
		);
		const buckets = job("lane", laneBucket);
		for (const [name, block] of [
			["lane-bucket.yml lane", buckets],
			["main_workspace_tests", job("main_workspace_tests")],
		] as const)
			assert.match(block, /ci-runner-preflight/u, name);
		const save = buckets.slice(
			buckets.indexOf("      - name: Save Turbo cache"),
		);
		assert.match(
			save,
			/^ {8}if: always\(\) && !inputs\.privileged && steps\.turbo-prune\.outputs\.save != 'false'$/mu,
		);
		assert.doesNotMatch(
			save.split("\n      - ")[0] ?? "",
			/strategy\.job-index|matrix\./u,
		);
		assert.match(
			job("main_workspace_tests"),
			/if: always\(\) && steps\.turbo-prune\.outputs\.save != 'false'/u,
		);
	});

	it("hands the planner an attestation only from a route job that reported it attested", () => {
		const lists = [
			'["pr_gate_plan","pr_gate_validation","workspace_tests","pr_affected","ci-guard"]',
			'["pr_gate_validation"]',
			"[]",
			"",
		];
		for (const flag of ["true", "false", "TRUE", ""])
			for (const list of lists) {
				const { attested } = runRoutePlan({
					GITHUB_EVENT_NAME: "pull_request",
					ROUTE_ATTESTED: flag,
					ROUTE_ATTESTED_JOBS: list,
					PR_FABRIC_GREEN: "",
				});
				assert.equal(
					attested,
					flag === "true" && list !== "" ? list : "[]",
					`${flag} ${list}`,
				);
			}
		const route = job("route");
		assert.match(
			route,
			/ROUTE_ATTESTED: \$\{\{ steps\.route\.outputs\.attested \}\}/u,
		);
		assert.match(
			route,
			/ROUTE_ATTESTED_JOBS: \$\{\{ steps\.route\.outputs\.attested-jobs \}\}/u,
		);
		assert.match(
			route,
			/PR_FABRIC_GREEN: \$\{\{ steps\.route\.outputs\.pr-fabric-green \}\}/u,
		);
	});

	it("skips each gate lane for an attestation that names it, and nothing else", () => {
		assert.deepEqual(laneSpec("pr-gate-validation").jobs, [
			"pr_gate_validation",
		]);
		assert.deepEqual(laneSpec("workspace-tests").jobs, ["workspace_tests"]);
		assert.deepEqual(laneSpec("pr-affected").jobs, ["pr_affected"]);
		assert.deepEqual(laneSpec("scripts-tests").jobs, ["scripts-tests"]);
		const table: ReadonlyArray<
			readonly [readonly string[], readonly string[]]
		> = [
			[
				[
					"pr_gate_plan",
					"pr_gate_validation",
					"workspace_tests",
					"pr_affected",
					"ci-guard",
				],
				["pr-gate-validation", "workspace-tests", "pr-affected"],
			],
			[["pr_gate_validation"], ["pr-gate-validation"]],
			[["workspace_tests"], ["workspace-tests"]],
			[["pr_affected"], ["pr-affected"]],
			[["ci-guard", "secret-scan"], []],
			[["pr_gate_validation_2", "xworkspace_tests", "pr_affected-old"], []],
			[[], []],
		];
		for (const [list, dropped] of table) {
			const planned = plannedLanes("pull_request", list);
			for (const id of gateLanes)
				assert.equal(
					planned.has(id),
					!dropped.includes(id),
					`${id} with ${JSON.stringify(list)}`,
				);
		}
	});

	it("plans a merge group the classifier reused as its own event, and only for a reported pr-fabric-green", () => {
		for (const [event, fabric, expected] of [
			["merge_group", "true", "merge_group_reused"],
			["merge_group", "TRUE", "merge_group"],
			["merge_group", "false", "merge_group"],
			["merge_group", "", "merge_group"],
			["pull_request", "true", "pull_request"],
		] as const)
			assert.equal(
				runRoutePlan({
					GITHUB_EVENT_NAME: event,
					PR_FABRIC_GREEN: fabric,
					ROUTE_ATTESTED: "",
					ROUTE_ATTESTED_JOBS: "",
				}).event,
				expected,
				`${event} ${fabric}`,
			);
		const reused = plannedLanes("merge_group_reused");
		const full = plannedLanes("merge_group");
		for (const id of ["pr-gate-validation", "workspace-tests"]) {
			assert.equal(reused.has(id), false, id);
			assert.ok(full.has(id), id);
		}
		assert.ok(reused.has("merge-group-smoke"));
		assert.equal(full.has("merge-group-smoke"), false);
	});

	it("requires the merge group smoke whenever the classifier reused the group", () => {
		const smoke = laneSpec("merge-group-smoke");
		for (const planned of ["true", "false", "", "FALSE"]) {
			const run = spawnSync("bash", [laneFile("merge-group-smoke.scope.sh")], {
				encoding: "utf8",
				env: { ...process.env, MERGE_GROUP_SMOKE: planned },
			});
			assert.equal(run.status, planned === "false" ? 78 : 0, planned);
			assert.equal(
				shellScope(lanesDir, { ...process.env, MERGE_GROUP_SMOKE: planned })(
					smoke,
				).needed,
				planned !== "false",
				planned,
			);
		}
	});

	it("runs the smoke only for a merge group the classifier reused", () => {
		const smoke = laneSpec("merge-group-smoke");
		assert.equal(smoke.name, "Merge group smoke");
		assert.deepEqual(smoke.events, ["merge_group_reused"]);
		assert.equal(smoke.timeout_minutes, 15);
		for (const event of ["pull_request", "merge_group"])
			assert.equal(plannedLanes(event).has(smoke.id), false, event);
	});

	it("builds and typechecks only the packages the group changes", () => {
		const script = laneFile("merge-group-smoke.sh");
		const base = "b".repeat(40);
		withDirectory("hobo-merge-group-smoke-", (directory) => {
			const calls = join(directory, "calls");
			const run = (parent: string, lanesOut: string) => {
				writeFileSync(calls, "");
				stub(
					directory,
					"git",
					`case "$1" in rev-parse) echo ${parent} ;; diff) echo packages/x/src/a.ts ;; esac`,
				);
				stub(
					directory,
					"node",
					`if [[ "$*" == *--build-concurrency ]]; then echo 3; exit; fi\ncat >/dev/null\nprintf '%b' ${JSON.stringify(lanesOut)}`,
				);
				stub(directory, "pnpm", `echo "pnpm $*" >> ${JSON.stringify(calls)}`);
				const child = spawnSync("bash", [script], {
					encoding: "utf8",
					env: {
						...process.env,
						PATH: `${directory}:${process.env.PATH ?? ""}`,
						LANE_TMP: directory,
						MERGE_GROUP_BASE_SHA: base,
					},
				});
				return { status: child.status, calls: readFileSync(calls, "utf8") };
			};
			const built = run(
				base,
				"--filter=./packages/internal/core/a\\n--filter=./packages/internal/data/b\\n",
			);
			assert.equal(built.status, 0);
			assert.match(
				built.calls,
				/^pnpm exec turbo run build typecheck --filter=\.\/packages\/internal\/core\/a --filter=\.\/packages\/internal\/data\/b --continue=never --concurrency=3$/mu,
			);
			const inert = run(base, "");
			assert.deepEqual(inert, { status: 0, calls: "" });
			const widened = run(base, "--filter=*\\n");
			assert.notEqual(widened.status, 0);
			assert.equal(widened.calls, "");
			const moved = run(
				"c".repeat(40),
				"--filter=./packages/internal/core/a\\n",
			);
			assert.notEqual(moved.status, 0);
			assert.equal(moved.calls, "");
		});
	});

	it("rejects an unreachable affected base and widens a merge group without one", () => {
		withDirectory("hobo-workspace-tests-", (directory) => {
			const bin = join(directory, "bin");
			const repo = join(directory, "repo");
			mkdirSync(bin);
			mkdirSync(repo);
			const base = twoCommitRepository(repo);
			const calls = join(directory, "calls");
			stub(
				bin,
				"node",
				[
					`printf '%s\\n' "$*" >> ${JSON.stringify(calls)}`,
					'case "$*" in',
					"  *--main-gate*) cat >/dev/null; echo affected ;;",
					"  *affected-lanes.mts*) cat >/dev/null; echo --filter=./packages/x ;;",
					"  *dependent-tests.mts*) cat >/dev/null ;;",
					"esac",
				].join("\n"),
			);
			const run = (env: Readonly<{ [name: string]: string }>) => {
				writeFileSync(calls, "");
				const child = spawnSync("bash", [laneFile("workspace-tests.sh")], {
					cwd: repo,
					encoding: "utf8",
					env: {
						...process.env,
						...gitIdentity,
						PATH: `${bin}:${process.env.PATH ?? ""}`,
						LANE_SHARD: "0",
						LANE_SHARDS: "8",
						LANE_ARTIFACTS: directory,
						PR_BASE_SHA: "",
						MERGE_GROUP_BASE_SHA: "",
						PROVEN_BASE: "",
						...env,
					},
				});
				const tests = readFileSync(calls, "utf8")
					.split("\n")
					.filter((line) => line.includes("dependent-tests.mts"));
				return { status: child.status, tests };
			};
			for (const env of [
				{ EVENT_NAME: "push", CI_BASE: base },
				{ EVENT_NAME: "pull_request", CI_BASE: "not-a-commit" },
				{ EVENT_NAME: "pull_request", CI_BASE: "" },
				{ EVENT_NAME: "pull_request", CI_BASE: base, LANE_SHARD: "" },
			]) {
				const rejected = run(env);
				assert.notEqual(rejected.status, 0, JSON.stringify(env));
				assert.deepEqual(rejected.tests, [], JSON.stringify(env));
			}
			const affected = run({ EVENT_NAME: "pull_request", CI_BASE: base });
			assert.equal(affected.status, 0);
			assert.equal(affected.tests.length, 1);
			assert.match(
				affected.tests[0] ?? "",
				new RegExp(`--base=${base} --shard=0/8 `, "u"),
			);
			for (const ciBase of ["", "0".repeat(40)]) {
				const widened = run({ EVENT_NAME: "merge_group", CI_BASE: ciBase });
				assert.equal(widened.status, 0, ciBase);
				assert.equal(widened.tests.length, 1, ciBase);
				assert.doesNotMatch(widened.tests[0] ?? "", /--base=/u, ciBase);
				assert.match(widened.tests[0] ?? "", /--shard=0\/8 --run /u, ciBase);
			}
		});
	});

	it("executes the filtered checks and retains both defaults when evidence fails", () => {
		withDirectory("hobo-affected-checks-", (directory) => {
			stub(directory, "git", "exit 0");
			stub(directory, "pnpm", 'echo "$*"');
			stub(
				directory,
				"node",
				'if [[ "$*" == *--remaining-checks* ]]; then cat >/dev/null; echo test:unit; exit "$STATUS"; fi; echo --filter=@hobo/ci',
			);
			for (const [status, tasks] of [
				["0", "test:unit"],
				["1", "lint test:unit"],
			]) {
				const run = spawnSync("bash", [laneFile("pr-affected.sh")], {
					encoding: "utf8",
					env: {
						PATH: `${directory}:${process.env.PATH ?? ""}`,
						STATUS: status,
						CI_BASE: "valid",
						EVENT_NAME: "pull_request",
						HOBO_PR_ROOT_LINT: "1",
						LANE_TMP: directory,
						LANE_ARTIFACTS: directory,
					},
				});
				assert.equal(run.status, 0, run.stderr);
				assert.ok(
					run.stdout.includes(
						`turbo run build typecheck ${tasks} test:schema test:contract:consumer --filter=@hobo/ci `,
					),
					run.stdout,
				);
			}
		});
	});

	it("fails the PR package lane if the impact planner fails", () => {
		withDirectory("hobo-affected-plan-", (directory) => {
			stub(
				directory,
				"git",
				'[ "$1" != diff ] || echo packages/internal/ci/core/src/x.ts',
			);
			stub(directory, "node", "exit 42");
			stub(directory, "pnpm", "exit 0");
			const run = spawnSync("bash", [laneFile("pr-affected.sh")], {
				env: {
					...process.env,
					PATH: `${directory}:${process.env.PATH ?? ""}`,
					LANE_TMP: directory,
					LANE_ARTIFACTS: directory,
					CI_BASE: "valid",
				},
			});
			assert.equal(run.status, 42);
		});
	});

	it("pins the PR merge base before the lanes compare with it", () => {
		const sha = "a".repeat(40);
		const eventBase = "b".repeat(40);
		withDirectory("hobo-pr-base-", (directory) => {
			const marker = join(directory, "injected");
			const capture = join(directory, "base");
			stub(
				directory,
				"git",
				`case "$1" in\n  cat-file) exit 0;;\n  merge-base) printf '%s' "$2" > "$CAPTURE"; printf '${sha}';;\n  *) exit 1;;\nesac`,
			);
			const env = {
				...process.env,
				PATH: `${directory}:${process.env.PATH ?? ""}`,
				CAPTURE: capture,
				CI_BASE: "",
				PR_HEAD_SHA: "",
			};
			const lane = `source ${JSON.stringify(laneFile("lib/bases.sh"))}\nlane_pr_base`;
			const pinned = spawnSync("bash", ["-c", lane], {
				encoding: "utf8",
				env: { ...env, PR_BASE_SHA: eventBase },
			});
			assert.equal(pinned.status, 0, pinned.stderr);
			assert.equal(pinned.stdout, sha);
			assert.equal(readFileSync(capture, "utf8"), eventBase);
			const invalid = spawnSync("bash", ["-c", lane], {
				encoding: "utf8",
				env: { ...env, PR_BASE_SHA: `main$(touch ${marker})` },
			});
			assert.notEqual(invalid.status, 0);
			assert.equal(existsSync(marker), false);

			const resolve = shellForStep(
				job("route"),
				"Resolve the base the lanes compare with",
			);
			const output = join(directory, "output");
			rmSync(capture, { force: true });
			writeFileSync(output, "");
			const routed = spawnSync("bash", ["-c", resolve], {
				encoding: "utf8",
				env: {
					...env,
					GITHUB_EVENT_NAME: "pull_request",
					GITHUB_OUTPUT: output,
					PR_BASE_SHA: eventBase,
				},
			});
			assert.equal(routed.status, 0, routed.stderr);
			assert.equal(readFileSync(output, "utf8"), `base=${sha}\n`);
			assert.equal(readFileSync(capture, "utf8"), eventBase);
			writeFileSync(output, "");
			const injected = spawnSync("bash", ["-c", resolve], {
				encoding: "utf8",
				env: {
					...env,
					GITHUB_EVENT_NAME: "pull_request",
					GITHUB_OUTPUT: output,
					PR_BASE_SHA: `main$(touch ${marker})`,
				},
			});
			assert.equal(injected.status, 0, injected.stderr);
			assert.equal(readFileSync(output, "utf8"), "base=\n");
			assert.equal(existsSync(marker), false);
		});
	});

	it("refuses external workspace coverage without an explicit CI diff base", () => {
		for (const args of [
			["--external-workspace-tests"],
			["--external-workspace-tests", "--staged", "--base=HEAD"],
		]) {
			const run = spawnSync(process.execPath, [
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

	it("prefers same-run lane bucket caches before older entries", () => {
		const buckets = job("lane", laneBucket);
		assert.equal(
			buckets.match(
				/shared-run: \$\{\{ github\.event_name == 'merge_group' \}\}/gu,
			)?.length,
			2,
		);
		const save = buckets.slice(
			buckets.indexOf("      - name: Save Turbo cache"),
		);
		assert.match(save, /^ {8}if: always\(\) && !inputs\.privileged && /mu);
		assert.match(job("lanes-privileged"), /^ {6}privileged: true$/mu);
		assert.match(
			cacheAction,
			/github\.run_id.*github\.run_attempt.*inputs\.preferred-job/u,
		);
		assert.match(cacheAction, /github\.job.*strategy\.job-index/u);
		assert.match(
			cacheAction,
			/steps\.shared-prerequisite\.outputs\.cache-hit != 'true'.*steps\.prerequisite\.outputs\.cache-matched-key == ''/u,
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
		const lane = readFileSync("scripts/ci/lanes/pr-gate-validation.sh", "utf8");
		const mergeGroup = lane.slice(
			lane.lastIndexOf('if [ "$EVENT_NAME" = "merge_group" ]; then'),
		);
		const windows = [
			...mergeGroup.matchAll(
				/^\s+timeout (\d+)m ((?:pnpm agent:check|mise run --skip-tools ci:check-wide)\b.*)$/gmu,
			),
		];
		assert.deepEqual(
			windows.map((match) => match[2]?.split(" -- ")[0]),
			["pnpm agent:check", "mise run --skip-tools ci:check-wide"],
		);
		for (const match of windows) {
			assert.equal(
				Number(match[1]),
				stepTimeoutMinutes(job("main-gate"), "S0 gate set"),
			);
			assert.ok(
				Number(match[1]) < laneSpec("pr-gate-validation").timeout_minutes,
			);
		}
	});
});

describe("merge-group S0 gate set scope", () => {
	const script = laneFile("pr-gate-validation.sh");
	const proven = "a".repeat(40);
	const groupBase = "c".repeat(40);

	function runGate(
		env: Readonly<{ [name: string]: string }>,
		mutate?: (source: string) => string,
	): readonly string[] {
		return withDirectory("hobo-s0-", (directory) => {
			const bin = join(directory, "bin");
			const log = join(directory, "calls.log");
			const count = join(directory, "proven-count");
			const turboCache = join(directory, "turbo-cache");
			mkdirSync(bin);
			if (env.LOCAL_TURBO_ARCHIVE === "true") {
				mkdirSync(turboCache);
				writeFileSync(join(turboCache, "task.tar.zst"), "");
			}
			stub(
				bin,
				"node",
				[
					`printf 'node %s\\n' "$*" >> ${JSON.stringify(log)}`,
					'case "$*" in',
					"  *ensure-nbgv-toolchain.mts*) exit ${TOOLCHAIN_EXIT:-0} ;;",
					"  *build-workspace.mts*) exit ${GENERATED_EXIT:-0} ;;",
					"  *build-plugin.mts*) exit ${BUNDLE_EXIT:-0} ;;",
					"  *check-plugin.ts*) exit ${PLUGIN_EXIT:-0} ;;",
					`  *proven-tree.mts*) n=$(( $(cat ${JSON.stringify(count)} 2>/dev/null || echo 0) + 1 )); echo "$n" > ${JSON.stringify(count)}; if [ "$n" = 1 ]; then printf '%s\\n' "$PROVEN_OUT"; else printf '%s\\n' "$PROVEN_RECHECK"; fi ;;`,
					`  *--main-gate*) cat >/dev/null; printf '%s\\n' "$SCOPE_OUT" ;;`,
					"  *affected-lanes.mts*) cat >/dev/null; echo --filter=./packages/x ;;",
					"esac",
				].join("\n"),
			);
			stub(bin, "pnpm", `printf 'pnpm %s\\n' "$*" >> ${JSON.stringify(log)}`);
			stub(bin, "mise", `printf 'mise %s\\n' "$*" >> ${JSON.stringify(log)}`);
			stub(
				bin,
				"git",
				'case "$1" in cat-file) exit 0 ;; diff) echo packages/x/a.ts ;; rev-parse) [[ "$2" == "HEAD^{tree}" || "$EQUAL_TREES" == true ]] && echo fixture-tree ;; *) exit 1 ;; esac',
			);
			let entry = script;
			if (mutate !== undefined) {
				entry = join(directory, "pr-gate-validation.sh");
				const source = readFileSync(script, "utf8");
				const mutant = mutate(source);
				assert.notEqual(mutant, source);
				symlinkSync(join(lanesDir, "lib"), join(directory, "lib"));
				writeFileSync(entry, mutant);
			}
			const result = spawnSync("bash", [entry], {
				cwd: directory,
				encoding: "utf8",
				timeout: 2_000,
				env: {
					PATH: `${bin}:${process.env.PATH ?? ""}`,
					EVENT_NAME: "merge_group",
					CI_BASE: groupBase,
					MERGE_GROUP_BASE_SHA: groupBase,
					PROVEN_BASE: "",
					PROVEN_TREE: "",
					PROVEN_OUT: "",
					PROVEN_RECHECK: "",
					EQUAL_TREES: "false",
					TURBO_CACHE: "local:rw",
					TURBO_CACHE_DIR: turboCache,
					...env,
				},
			});
			assert.equal(
				result.status,
				Number(env.EXPECTED_EXIT ?? 0),
				result.stderr,
			);
			return readFileSync(log, "utf8").trim().split("\n");
		});
	}

	it("detects mutations that detach the cold validation barriers", () => {
		const failure = {
			EQUAL_TREES: "true",
			TOOLCHAIN_EXIT: "1",
			EXPECTED_EXIT: "1",
		};
		runGate(failure);
		assert.throws(
			() =>
				runGate(failure, (source) => source.replace('wait "$toolchain"', ":")),
			assert.AssertionError,
		);
	});

	it("fails closed for any failed cold validation step and honors either cache tier", () => {
		fc.assert(
			fc.property(
				fc.constantFrom("GENERATED", "BUNDLE", "TOOLCHAIN", "PLUGIN"),
				fc.boolean(),
				fc.boolean(),
				(step, local, remote) => {
					const cached = local || remote;
					const expectedExit =
						cached && (step === "GENERATED" || step === "TOOLCHAIN")
							? "0"
							: "1";
					const calls = runGate({
						EQUAL_TREES: "true",
						LOCAL_TURBO_ARCHIVE: String(local),
						TURBO_CACHE: remote ? "local:rw,remote:ro" : "local:rw",
						[`${step}_EXIT`]: "1",
						EXPECTED_EXIT: expectedExit,
					});
					assert.equal(
						calls.some((call) => call.includes("build-workspace.mts")),
						!cached,
					);
					if (expectedExit === "1" && step !== "PLUGIN")
						assert.ok(
							!calls.some((call) =>
								call.includes("scripts/agent/check-plugin.ts"),
							),
						);
				},
			),
			{ numRuns: 36, seed: 3680 },
		);
	});

	it("keeps unconditional merge checks but avoids the repository sweep for the same base tree", () => {
		const calls = runGate({ SCOPE_OUT: "repo-wide", EQUAL_TREES: "true" });
		assert.ok(calls.some((call) => call.includes("assert-ci-contract.ts")));
		assert.ok(
			calls.every((call) => !call.includes("ci-runner-image-contract")),
		);
		assert.ok(
			calls.some((call) =>
				call.includes(
					"build-workspace.mts --filter @hobo/cli --filter @hobo/agent-skills --verify-generated",
				),
			),
		);
		assert.ok(
			calls.some((call) => call.includes("scripts/agent/build-plugin.mts")),
		);
		assert.ok(
			calls.some((call) => call.includes("scripts/agent/check-plugin.ts")),
		);
		assert.ok(!calls.includes("mise run --skip-tools ci:check-wide"));
		assert.ok(!calls.some((call) => call.startsWith("pnpm agent:check")));
	});

	const turboPluginBuild =
		"pnpm exec turbo run build --filter=@hobo/cli... --filter=@hobo/agent-skills";

	function assertPluginSequence(calls: readonly string[]): void {
		const build = calls.indexOf(turboPluginBuild);
		const bundle = calls.findIndex((call) =>
			call.includes("scripts/agent/build-plugin.mts"),
		);
		const verify = calls.findIndex((call) =>
			call.includes("scripts/agent/check-plugin.ts"),
		);
		assert.ok(
			build >= 0 && bundle > build && verify > bundle,
			calls.join("\n"),
		);
		assert.equal(
			calls.filter((call) => call.startsWith("pnpm exec turbo run build"))
				.length,
			1,
		);
	}

	it("uses Turbo when either cache tier is available for an unchanged merge group", () => {
		for (const cache of [
			{ TURBO_CACHE: "local:rw,remote:ro" },
			{ LOCAL_TURBO_ARCHIVE: "true" },
		]) {
			const calls = runGate({ EQUAL_TREES: "true", ...cache });
			assertPluginSequence(calls);
			assert.ok(!calls.some((call) => call.includes("build-workspace.mts")));
		}
	});

	it("fails closed when the pinned release toolchain cannot be prepared", () => {
		const calls = runGate({
			EQUAL_TREES: "true",
			TOOLCHAIN_EXIT: "1",
			EXPECTED_EXIT: "1",
		});
		assert.ok(calls.some((call) => call.includes("ensure-nbgv-toolchain.mts")));
		assert.ok(!calls.some((call) => call.includes("check-plugin.ts")));
	});

	function assertPluginBuildFirst(calls: readonly string[]): void {
		const build = calls.indexOf(turboPluginBuild);
		const check = calls.findIndex(
			(call) =>
				call === "mise run --skip-tools ci:check-wide" ||
				call.startsWith("pnpm agent:check "),
		);
		assert.ok(build >= 0, calls.join("\n"));
		assert.ok(check > build, calls.join("\n"));
		assertPluginSequence(calls);
		assert.equal(calls.includes("pnpm run lint:all"), false, calls.join("\n"));
	}

	it("keeps the checked-out group head for a repo-wide check", () => {
		const calls = runGate({ SCOPE_OUT: "repo-wide" });
		assert.equal(
			calls.some((call) => call.includes("proven-tree.mts")),
			false,
			calls.join("\n"),
		);
		assertPluginBuildFirst(calls);
		assert.ok(
			calls.includes("mise run --skip-tools ci:check-wide"),
			calls.join("\n"),
		);
		assert.equal(
			calls.some((call) => call.startsWith("pnpm agent:check")),
			false,
			calls.join("\n"),
		);
	});

	it("diffs an affected check from the proven tree", () => {
		const calls = runGate({
			SCOPE_OUT: "affected",
			PROVEN_BASE: proven,
			PROVEN_TREE: "b".repeat(40),
			PROVEN_OUT: proven,
			PROVEN_RECHECK: proven,
		});
		assert.equal(
			calls.filter((call) => call.includes("proven-tree.mts")).length,
			2,
			calls.join("\n"),
		);
		assertPluginBuildFirst(calls);
		assert.ok(
			calls.includes(
				`pnpm agent:check -- --promotion --base=${proven} --external-workspace-tests --external-plugin-check`,
			),
			calls.join("\n"),
		);
		assert.equal(
			calls.includes("mise run --skip-tools ci:check-wide"),
			false,
			calls.join("\n"),
		);
	});

	it("diffs an affected check from the group base when the proven tree does not hold", () => {
		const calls = runGate({
			SCOPE_OUT: "affected",
			PROVEN_BASE: proven,
			PROVEN_TREE: "b".repeat(40),
			PROVEN_OUT: "",
		});
		assert.ok(
			calls.includes(
				`pnpm agent:check -- --promotion --base=${groupBase} --external-workspace-tests --external-plugin-check`,
			),
			calls.join("\n"),
		);
	});

	it("widens to the repo-wide check when the proven tree fails its recheck", () => {
		const calls = runGate({
			SCOPE_OUT: "affected",
			PROVEN_BASE: proven,
			PROVEN_TREE: "b".repeat(40),
			PROVEN_OUT: proven,
			PROVEN_RECHECK: "",
		});
		assertPluginBuildFirst(calls);
		assert.ok(
			calls.includes("mise run --skip-tools ci:check-wide"),
			calls.join("\n"),
		);
		assert.equal(
			calls.some((call) => call.startsWith("pnpm agent:check")),
			false,
			calls.join("\n"),
		);
	});
});

describe("DCO sign-off check", () => {
	const lane = laneShell("pr-gate-validation");
	const pullRequest = lane.slice(
		lane.indexOf('if [ "$EVENT_NAME" = "pull_request" ]; then'),
	);
	const blockStart = pullRequest.indexOf("\tDCO_BASE=");
	const blockEnd = pullRequest.indexOf("\tpnpm run lint:all");
	assert.ok(blockStart >= 0 && blockEnd > blockStart, "missing DCO block");
	assert.ok(
		blockEnd < pullRequest.indexOf("\nfi\n"),
		"DCO runs only for pull requests",
	);
	const block = pullRequest.slice(blockStart, blockEnd);
	const innerStart = block.indexOf("\t(\n");
	const innerEnd = block.indexOf("\n\t) || dco_status=$?");
	assert.ok(innerStart >= 0 && innerEnd > innerStart, "missing DCO subshell");
	const inner = block.slice(innerStart + 3, innerEnd);

	function repository() {
		const directory = mkdtempSync(join(tmpdir(), "hobo-dco-"));
		const env = { ...process.env, ...gitIdentity };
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
			check: (baseRef = "") =>
				spawnSync("bash", ["-c", inner], {
					cwd: directory,
					env: { ...env, DCO_BASE: `origin/${baseRef || "main"}` },
					encoding: "utf8",
				}),
			lane: (baseRef = "") =>
				spawnSync("bash", ["-c", `set -euo pipefail\n${block}`], {
					cwd: directory,
					env: { ...env, GITHUB_BASE_REF: baseRef },
					encoding: "utf8",
				}),
		};
	}

	it("checks the commits a contributor wrote, skips merge commits, and reports a missing sign-off as advisory", () => {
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
			const signedLane = repo.lane();
			assert.equal(
				signedLane.status,
				0,
				`${signedLane.stdout}${signedLane.stderr}`,
			);
			assert.match(
				signedLane.stdout,
				/All commits carry a matching DCO sign-off\./u,
			);
			assert.doesNotMatch(signedLane.stdout, /DCO sign-off check failed/u);

			repo.git("commit", "--quiet", "--allow-empty", "-m", "unsigned");
			const unsigned = repo.check();
			assert.equal(unsigned.status, 1);
			assert.match(
				unsigned.stdout,
				/::warning::missing or mismatched DCO sign-off on [0-9a-f]+ unsigned /u,
			);
			assert.match(unsigned.stdout, /^1 commit\(s\) without/mu);
			const unsignedLane = repo.lane("main");
			assert.equal(
				unsignedLane.status,
				0,
				`${unsignedLane.stdout}${unsignedLane.stderr}`,
			);
			assert.match(
				unsignedLane.stdout,
				/::warning::missing or mismatched DCO sign-off on [0-9a-f]+ unsigned /u,
			);
			assert.match(unsignedLane.stdout, /^1 commit\(s\) without/mu);
			assert.match(
				unsignedLane.stdout,
				/^::warning::DCO sign-off check failed \(advisory, exit 1\)$/mu,
			);
			assert.doesNotMatch(unsignedLane.stdout, /All commits carry/u);
		} finally {
			rmSync(repo.directory, { recursive: true, force: true });
		}
	});

	it("fails rather than passing when the commit range cannot be listed", () => {
		const repo = repository();
		try {
			repo.git("commit", "--quiet", "--allow-empty", "-m", "unsigned");
			const run = repo.check("missing");
			assert.notEqual(run.status, 0);
			assert.doesNotMatch(run.stdout, /All commits carry/u);
			const advisory = repo.lane("missing");
			assert.equal(advisory.status, 0, `${advisory.stdout}${advisory.stderr}`);
			assert.doesNotMatch(advisory.stdout, /All commits carry/u);
			const exit = advisory.stdout.match(
				/^::warning::DCO sign-off check failed \(advisory, exit (\d+)\)$/mu,
			)?.[1];
			assert.ok(exit !== undefined, advisory.stdout);
			assert.notEqual(Number(exit), 0);
		} finally {
			rmSync(repo.directory, { recursive: true, force: true });
		}
	});
});

describe("validation runner loss", () => {
	it("replays provisioning failures and disconnections but refuses failed checks", () => {
		const current = readFileSync(".github/workflows/hobo-ci.yml", "utf8");
		const script = shellForStep(
			job("validation-probe", current),
			"Classify interrupted validation",
		);
		const setup = {
			name: "Set up job",
			status: "completed",
			conclusion: "success",
		};
		const running = {
			name: "Check pull request or merge group",
			status: "in_progress",
			conclusion: null,
		};
		const pending = {
			name: "Post checkout",
			status: "pending",
			conclusion: null,
		};
		withDirectory("hobo-validation-loss-", (directory) => {
			stub(directory, "curl", 'cat "$JOBS"');
			const output = join(directory, "output");
			const jobsFile = join(directory, "jobs");
			const jobData = {
				name: "Validate planned checks",
				status: "completed",
				conclusion: "failure",
				steps: [setup, running, pending],
			};
			const probe = (jobs: unknown[], expected: boolean) => {
				writeFileSync(output, "");
				writeFileSync(jobsFile, JSON.stringify({ jobs }));
				const result = spawnSync("bash", ["-c", script], {
					encoding: "utf8",
					env: {
						...process.env,
						PATH: directory + ":" + process.env.PATH,
						JOBS: jobsFile,
						RUNNER_TEMP: directory,
						GITHUB_JOB: "validation-probe",
						GITHUB_OUTPUT: output,
						GH_TOKEN: "",
						GITHUB_API_URL: "",
						GITHUB_REPOSITORY: "repo",
						GITHUB_RUN_ID: "1",
						GITHUB_RUN_ATTEMPT: "1",
					},
				});
				assert.equal(result.status, 0, result.stderr);
				assert.equal(readFileSync(output, "utf8").trim(), "retry=" + expected);
			};
			probe([jobData], true);
			const refused = {
				...jobData,
				steps: [
					setup,
					{ ...setup, name: "Set up runner", conclusion: "failure" },
					{ ...setup, name: "Checkout", conclusion: "skipped" },
				],
			};
			probe([refused], true);
			for (const name of ["Main integration", "Validate group 2"])
				probe([{ ...refused, name }], true);
			probe(
				[{ ...refused, name: "relay-validate / RelayRunner", steps: [] }],
				true,
			);
			probe(
				[
					{ ...refused, name: "Validate group 1" },
					{
						...refused,
						name: "Validate group 2",
						steps: [
							setup,
							{ ...running, status: "completed", conclusion: "failure" },
						],
					},
				],
				false,
			);
			probe(
				[
					{
						...refused,
						steps: [
							...refused.steps,
							{
								...setup,
								name: "Check pull request or merge group",
								conclusion: "failure",
							},
						],
					},
				],
				false,
			);
			probe([{ ...jobData, steps: [] }], true);
			probe([], false);
			probe([jobData, jobData], false);
			for (const conclusion of ["cancelled", "timed_out", "success", null])
				probe([{ ...jobData, conclusion }], false);
			for (const conclusion of [
				"failure",
				"cancelled",
				"timed_out",
				"action_required",
			])
				probe(
					[
						{
							...jobData,
							steps: [setup, { ...setup, conclusion }, running, pending],
						},
					],
					false,
				);
			for (const steps of [
				null,
				[setup],
				[setup, pending],
				[setup, running, running],
				[running],
				[setup, { ...running, conclusion: "failure" }],
			])
				probe([{ ...jobData, steps }], false);
			assert.match(
				job("validate-retry", current),
				/steps: \*validation-steps/u,
			);
			assert.match(
				job("validate-direct", current),
				/steps: \*validation-steps/u,
			);
			assert.match(job("direct-probe", current), /\*classify-interruption/u);
			assert.match(job("validate-retry", current), /runs-on: ubuntu-latest/u);
		});
	});
});

describe("release required gate", () => {
	const release = readFileSync(".github/workflows/release-hobo.yml", "utf8");
	const contract = laneSpec("release-contract");
	const rehearsals = [
		"release-oci-live",
		"release-pages-browser-wit-smoke",
	] as const;

	it("moves the release PR gate into release lanes the PR impact gate requires", () => {
		assert.doesNotMatch(release, /^ {2}release-pr-gate:$/mu);
		assert.ok(
			[contract.from]
				.flat()
				.includes(".github/workflows/release-hobo.yml#release-pr-gate"),
		);
		assert.deepEqual(contract.jobs ?? [], []);
		for (const id of rehearsals) {
			assert.deepEqual(laneSpec(id).events, ["workflow_dispatch"]);
			assert.ok(plannedLanes("workflow_dispatch").has(id), id);
		}
		for (const event of ["pull_request", "merge_group", "merge_group_reused"]) {
			const planned = plannedLanes(event);
			assert.ok(planned.has("release-contract"), event);
			for (const id of rehearsals)
				assert.ok(!planned.has(id), `${event} ${id}`);
		}
	});

	it("runs the candidate contract even if a legacy local result named it", () => {
		const flags = ["true", "false", "TRUE", ""];
		const lists = [
			'["release-contract"]',
			'["ci-guard","release-contract"]',
			'["ci-guard"]',
			'["release-contract-old"]',
			"[]",
			"",
		];
		withDirectory("hobo-release-gate-", (directory) => {
			stub(directory, "pnpm", "exit 3");
			stub(directory, "node", "exit 3");
			for (const flag of flags)
				for (const list of lists) {
					const run = spawnSync("bash", [laneFile("release-contract.sh")], {
						encoding: "utf8",
						env: {
							...process.env,
							PATH: `${directory}:${process.env.PATH ?? ""}`,
							LANE_TMP: directory,
							LANE_ARTIFACTS: directory,
							ROUTE_ATTESTED: flag,
							ROUTE_ATTESTED_JOBS: list,
						},
					});
					assert.equal(run.status, 3, `${flag} ${list}`);
					const handed = runRoutePlan({
						GITHUB_EVENT_NAME: "pull_request",
						ROUTE_ATTESTED: flag,
						ROUTE_ATTESTED_JOBS: list,
						PR_FABRIC_GREEN: "",
					}).attested;
					const jobsAttested: readonly string[] = JSON.parse(handed);
					assert.equal(
						plannedLanes("pull_request", jobsAttested).has("release-contract"),
						true,
						`${flag} ${list}`,
					);
				}
		});
	});

	it("prepares the release shard once and shares its successful SDK build across live checks", () => {
		withDirectory("hobo-release-sdk-", (directory) => {
			const log = join(directory, "commands");
			stub(
				directory,
				"git",
				'if [ "$1" = rev-parse ]; then echo 0123456789; fi',
			);
			stub(directory, "docker", 'test -e "$COMMAND_LOG.cli"');
			stub(
				directory,
				"node",
				`if [[ "$1" == -e ]]; then
  echo manual
  exit 0
fi
case "$2" in
  scripts/release/release-oci-affected.mts)
    if [[ "$4" != --shard=1/2 ]]; then exit 6; fi
    echo 'hobo-cli hobo-mcp'
    ;;
  scripts/ci/ensure-ci-worker-image.mts) echo worker-image >>"$COMMAND_LOG"; exit 5 ;;
  scripts/release/build-release-oci-image.mts)
    if [[ "$3" == --prepare-host ]]; then
      echo prepare >>"$COMMAND_LOG"
      if [[ "$SCENARIO" == prepare-fails ]]; then exit 3; fi
      touch "$COMMAND_LOG.prepared"
      exit 0
    fi
    if [[ "$4" == --keep-candidate ]]; then
      [[ "$5" == --host-prepared && -e "$COMMAND_LOG.prepared" ]] || exit 4
    fi
    echo "build $3 $4" >>"$COMMAND_LOG"
    if [[ "$3 $4" == 'hobo-sdk --keep-candidate' && "$FAIL_FIRST" == yes && ! -e "$COMMAND_LOG.retried" ]]; then
      touch "$COMMAND_LOG.retried"
      exit 1
    fi
    if [[ "$3 $4" == 'hobo-cli --keep-candidate' ]]; then touch "$COMMAND_LOG.cli"; fi
    if [[ "$3 $4" == 'hobo-cli --cleanup-only' ]]; then rm -f "$COMMAND_LOG.cli"; fi
    ;;
  *) echo "unexpected release prerequisite: $2" >&2; exit 77 ;;
esac`,
			);
			stub(
				directory,
				"pnpm",
				'echo "test $HOBO_RELEASE_OCI_IMAGE_ID" >>"$COMMAND_LOG"',
			);
			for (const scenario of ["success", "sdk-fails", "prepare-fails"]) {
				const failFirst = scenario === "sdk-fails";
				writeFileSync(log, "");
				const result = spawnSync("bash", [laneFile("release-oci-live.sh")], {
					encoding: "utf8",
					env: {
						...process.env,
						PATH: `${directory}:${process.env.PATH ?? ""}`,
						LANE_TMP: directory,
						LANE_SHARD: "1",
						LANE_SHARDS: "2",
						ROUTE_ATTESTED: "false",
						COMMAND_LOG: log,
						FAIL_FIRST: failFirst ? "yes" : "no",
						SCENARIO: scenario,
					},
				});
				assert.equal(
					result.status,
					scenario === "prepare-fails" ? 3 : failFirst ? 1 : 0,
					result.stderr,
				);
				const commands = readFileSync(log, "utf8").trim().split("\n");
				if (scenario === "prepare-fails") {
					assert.deepEqual(
						commands.filter((line) => !line.endsWith("--cleanup-only")),
						["prepare"],
					);
					continue;
				}
				assert.deepEqual(
					commands.filter((line) => !line.endsWith("--cleanup-only")),
					[
						"prepare",
						"build hobo-sdk --keep-candidate",
						...(failFirst ? ["build hobo-sdk --keep-candidate"] : []),
						"build hobo-cli --keep-candidate",
						...(failFirst ? [] : ["test hobo-cli"]),
						"build hobo-mcp --keep-candidate",
						"test hobo-mcp",
					],
				);
				assert.equal(commands.at(-1), "build hobo-sdk --cleanup-only");
			}
		});
	});

	it("rejects a fully skipped release run even for a draft", () => {
		const run = (
			event: string,
			draft: string,
			extra: Readonly<{ [name: string]: string }> = {},
		) =>
			spawnSync("bash", ["-c", gateScript], {
				encoding: "utf8",
				env: {
					...process.env,
					EVENT_NAME: event,
					PULL_REQUEST_DRAFT: draft,
					ROUTE_RESULT: "skipped",
					LANES_ANY: "",
					LANES_RESULT: "skipped",
					PRIVILEGED_ANY: "",
					PRIVILEGED_RESULT: "skipped",
					...extra,
				},
			});
		for (const draft of ["true", "false", ""]) {
			const rejected = run("pull_request", draft);
			assert.notEqual(rejected.status, 0, draft);
			assert.match(rejected.stderr, /Route runners did not succeed/u);
		}
		const failedRoute = run("pull_request", "true", {
			ROUTE_RESULT: "failure",
		});
		assert.notEqual(failedRoute.status, 0);
		assert.match(failedRoute.stderr, /Route runners did not succeed/u);
		const mergeGroup = run("merge_group", "true");
		assert.notEqual(mergeGroup.status, 0);
		assert.match(mergeGroup.stderr, /Route runners did not succeed/u);
		const failedPrivileged = run("pull_request", "false", {
			ROUTE_RESULT: "success",
			LANES_ANY: "true",
			LANES_RESULT: "success",
			PRIVILEGED_ANY: "true",
			PRIVILEGED_RESULT: "failure",
		});
		assert.notEqual(failedPrivileged.status, 0);
		assert.match(
			failedPrivileged.stderr,
			/Privileged lanes: planned=true result=failure/u,
		);
	});
});
