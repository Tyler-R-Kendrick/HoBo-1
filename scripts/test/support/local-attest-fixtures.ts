import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { fileURLToPath } from "node:url";
import {
	ATTESTORS_PATH,
	type AttestationEvent,
	type AttestedJobResult,
	keyIdOf,
	signStatement,
} from "../../ci/attestation.mts";
import { type PlannedJob, parsePlan } from "../../ci/attested-jobs.mts";
import {
	GIT_LOCATION_VARIABLES,
	git,
	resolveRunTarget,
	runAttestedJobs,
	trustEntryFor,
} from "../../ci/local-attest.mts";

for (const name of GIT_LOCATION_VARIABLES) delete process.env[name];
for (const name of Object.keys(process.env)) {
	if (
		name === "GIT_CONFIG" ||
		name === "GIT_CONFIG_COUNT" ||
		name === "GIT_CONFIG_PARAMETERS" ||
		/^GIT_CONFIG_(KEY|VALUE)_[0-9]+$/u.test(name)
	)
		delete process.env[name];
}

export function releaseBrokenCleanup(scratch: string): void {
	const info = join(scratch, "objects", "info");
	const hold = join(info, "hobo-hold");
	if (existsSync(hold)) spawnSync("chattr", ["-i", hold], { stdio: "ignore" });
	chmodSync(info, 0o700);
}

export const script = fileURLToPath(
	new URL("../../ci/local-attest.mts", import.meta.url),
);
export const scratch = mkdtempSync(join(tmpdir(), "hobo-local-attest-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

let counter = 0;
export const directory = (name: string) => {
	const path = join(scratch, `${name}-${counter++}`);
	mkdirSync(path, { recursive: true, mode: 0o700 });
	return path;
};

export const IDENTITY = [
	"-c",
	"user.name=Test",
	"-c",
	"user.email=test@example.invalid",
	"-c",
	"commit.gpgsign=false",
];

export const supportsNoLazyFetch = () =>
	spawnSync("git", ["--no-lazy-fetch", "--version"], { stdio: "ignore" })
		.status === 0;
export const unprovedHeadMessage = () =>
	supportsNoLazyFetch()
		? /not verifiably on a branch of origin/u
		: /Git 2\.45 or newer/u;

export function commit(
	repo: string,
	files: Readonly<Record<string, string>>,
): string {
	for (const [name, text] of Object.entries(files)) {
		mkdirSync(join(repo, name, ".."), { recursive: true });
		writeFileSync(join(repo, name), text);
	}
	git(repo, ["add", "-A"]);
	git(repo, [...IDENTITY, "commit", "--quiet", "-m", "change"]);
	return git(repo, ["rev-parse", "HEAD"]);
}

export function repository(files: Readonly<Record<string, string>>): string {
	const repo = directory("repo");
	git(repo, ["init", "--quiet", "--initial-branch=main"]);
	commit(repo, { ".gitignore": ".hobo/attestations-out/\n", ...files });
	return repo;
}

export const EVENT_IS_ONE_OF_OURS =
	"${{ github.event_name == 'pull_request' || github.event_name == 'merge_group' }}";

export const planOf = (jobs: readonly object[]) => jobs;

export function buildPlan(
	jobs: readonly object[],
	record: string,
): PlannedJob[] {
	return parsePlan(
		JSON.stringify({
			jobs: jobs.map((job) => ({
				workflow: ".github/workflows/hobo-ci.yml",
				workflowEnv: { RECORD: record },
				env: {},
				outputs: {},
				...job,
			})),
		}),
	);
}

export const passingPlan = planOf([
	{
		id: "pr_gate_validation",
		if: EVENT_IS_ONE_OF_OURS,
		outputs: {
			shards: "${{ steps.plan.outputs.shards }}",
			base: "${{ steps.plan.outputs.base }}",
		},
		steps: [
			{
				uses: "actions/checkout@x",
				local: "skip",
				reason: "the developer's own checkout",
			},
			{
				name: "Install",
				run: 'echo "install:$GITHUB_EVENT_NAME" >> "$RECORD"',
				local: "run",
			},
			{
				name: "Plan",
				id: "plan",
				env: {
					PR_BASE: "${{ github.event.pull_request.base.sha }}",
					GROUP_BASE: "${{ github.event.merge_group.base_sha }}",
				},
				run: [
					'echo "shards=[4, 7]" >> "$GITHUB_OUTPUT"',
					'echo "base=$(git rev-parse HEAD^1)" >> "$GITHUB_OUTPUT"',
					'echo "parents:$(git rev-parse HEAD^1):$(git rev-parse HEAD^2):${PR_BASE:-none}:${GROUP_BASE:-none}" >> "$RECORD"',
				].join("\n"),
				local: "run",
			},
			{
				name: "Merge group only",
				if: "github.event_name == 'merge_group'",
				run: 'echo "group-only" >> "$RECORD"',
				local: "run",
			},
			{
				name: "Allowed to fail",
				continueOnError: true,
				run: "echo allowed-failure; exit 3",
				local: "run",
			},
			{
				name: "Prune",
				run: 'echo "pruned" >> "$RECORD"',
				local: "skip",
				reason: "tidies the CI machine, not this one",
			},
		],
	},
	{
		id: "workspace_tests",
		if: "${{ !cancelled() && needs.pr_gate_validation.result == 'success' }}",
		matrix:
			"${{ fromJSON(needs.pr_gate_validation.outputs.shards || '[0, 1, 2]') }}",
		steps: [
			{
				name: "Install",
				run: 'echo "install:$GITHUB_EVENT_NAME" >> "$RECORD"',
				local: "run",
			},
			{
				name: "Tests",
				env: {
					SHARD: "${{ strategy.job-index }}",
					TOTAL: "${{ strategy.job-total }}",
					BASE: "${{ needs.pr_gate_validation.outputs.base }}",
				},
				run: 'echo "tests:$GITHUB_EVENT_NAME:$SHARD/$TOTAL:${{ matrix.shard }}:$BASE" >> "$RECORD"',
				local: "run",
			},
		],
	},
	{
		id: "ci-guard",
		if: "${{ github.event_name == 'pull_request' }}",
		steps: [
			{
				name: "Guard",
				run: 'echo "guard:${{ github.sha }}" >> "$RECORD"',
				local: "run",
			},
		],
	},
]);

export const TEST_TOOLS = {
	node: "v0.0.0-test",
	pnpm: "0.0.0-test",
	turbo: "0.0.0-test",
};

export async function runIn(
	jobs: readonly object[],
	events: readonly AttestationEvent[] = ["pull_request", "merge_group"],
	skipJobs: readonly string[] = [],
	fresh = false,
	machine: { engine?: string; env?: NodeJS.ProcessEnv } = {
		engine: "29.0.0-test",
	},
	initialFiles: Readonly<Record<string, string>> = {},
	headFiles: Readonly<Record<string, string>> = {},
	setupBase?: (repo: string) => void,
) {
	const { privateKey, publicKey } = generateKeyPairSync("ed25519");
	const entry = trustEntryFor(privateKey, {
		nowMs: Date.now(),
		days: 1,
		note: "made by a test",
	});
	const repo = repository({
		"mise.toml": "[tools]\n",
		"mise.lock": "\n",
		[ATTESTORS_PATH]: JSON.stringify([entry]),
		...initialFiles,
	});
	setupBase?.(repo);
	git(repo, ["branch", "base"]);
	const head = commit(repo, { "change.txt": "changed\n", ...headFiles });
	const record = join(directory("record"), "record");
	writeFileSync(record, "");
	const target = resolveRunTarget({ cwd: repo, baseRef: "base" });
	const outcome = runAttestedJobs({
		target,
		plan: buildPlan(jobs, record),
		events,
		skipJobs,
		privateKey,
		fresh,
		env: { ...process.env, TURBO_FORCE: "", ...machine.env },
		engineVersion: () => machine.engine,
		toolVersions: () => ({ ...TEST_TOOLS }),
	});
	return {
		repo,
		head,
		target,
		outcome,
		privateKey,
		keyId: keyIdOf(publicKey),
		lines: () => readFileSync(record, "utf8").trim().split("\n"),
	};
}

export function workflowJobOf(id: string): string {
	const job = parsePlan(
		readFileSync("scripts/ci/attested-jobs.json", "utf8"),
	).find((entry) => entry.id === id);
	return job?.workflowJob ?? id;
}

export function addToWorkflowJob(
	text: string,
	job: string,
	lines: string,
): string {
	const header = `\n  ${job}:\n`;
	assert.ok(text.includes(header), `the workflow has no job ${job}`);
	return text.replace(header, `${header}${lines}`);
}

export async function signoffFixture(
	hasEngine = true,
	drift = false,
	extraJobs: string[] = [],
	mutateFiles?: (files: Record<string, string>) => void,
) {
	const jobs = [
		"pr_gate_validation",
		"workspace_tests",
		"pr_affected",
		"ci-guard",
		"secret-scan",
		...extraJobs,
	].map((id) => ({
		id,
		if: ["pr_affected", "ci-guard", "secret-scan"].includes(id)
			? "github.event_name == 'pull_request'"
			: undefined,
		steps: [{ name: id, run: `echo ${id} >/dev/null`, local: "run" }],
	}));
	const sourceRoot = fileURLToPath(new URL("../../..", import.meta.url));
	const sourcePaths = [
		"scripts/ci/attested-jobs.json",
		".github/workflows/hobo-ci.yml",
		".github/workflows/lane-bucket.yml",
		".github/workflows/release-hobo.yml",
		"scripts/ci/memory-env.mts",
		...[
			"ci-runner-preflight",
			"turbo-cache",
			"pnpm-store",
			"ci-trace",
			"hobo-repo-checkout",
			"hobo-checkout",
		].map((name) => `.github/actions/${name}/action.yml`),
	];
	const files = Object.fromEntries(
		sourcePaths.map((path) => [
			path,
			readFileSync(
				join(
					sourceRoot,
					path === ".github/workflows/hobo-ci.yml"
						? "scripts/test/fixtures/legacy-hobo-fabric.yml"
						: path,
				),
				"utf8",
			),
		]),
	);
	Object.assign(files, {
		"package.json": '{"name":"signoff-fixture","private":true}\n',
		"pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
		"pnpm-workspace.yaml": "packages: []\n",
	});
	if (drift) {
		assert.equal(workflowJobOf("ci-guard"), "lanes");
		const path = ".github/workflows/lane-bucket.yml";
		const original = files[path] ?? "";
		files[path] = original.replace(
			/(\n {2}lane:\n(?: {4}.*\n)*? {4}env:\n)/u,
			"$1      HOBO_SIGNOFF_DRIFT: test\n",
		);
		assert.notEqual(files[path], original);
	}
	mutateFiles?.(files);
	const run = await runIn(
		jobs,
		["pull_request", "merge_group"],
		[],
		false,
		hasEngine ? { engine: "29.0.0-test" } : {},
		files,
	);
	const executed = await run.outcome;
	const gateResults: AttestedJobResult[] = hasEngine
		? [
				"pr_gate_validation",
				"workspace_tests",
				"pr_affected",
				"scripts-tests",
			].map((id) => {
				const events: AttestationEvent[] =
					id === "pr_affected"
						? ["pull_request"]
						: ["pull_request", "merge_group"];
				const checks = id === "scripts-tests" ? 4 : 1;
				return {
					id,
					status: "passed",
					events,
					commands: events.length * checks,
					eventChecks:
						id === "pr_affected"
							? { pull_request: checks }
							: { pull_request: checks, merge_group: checks },
					executionMode: "each-step-v1",
					durationMs: 1,
					logDigest: `sha256:${"f".repeat(64)}`,
				};
			})
		: [];
	const results = [
		...gateResults,
		...executed.envelope.statement.results.filter(
			(result) => !gateResults.some((gate) => gate.id === result.id),
		),
	];
	const envelope = signStatement(
		{
			...executed.envelope.statement,
			jobs: results.map((result) => result.id),
			results,
		},
		run.privateKey,
	);
	writeFileSync(executed.file, JSON.stringify(envelope));
	const outcome = { ...executed, envelope };
	const remote = directory("signoff-remote");
	git(remote, ["init", "--bare", "--quiet"]);
	git(run.repo, ["remote", "add", "origin", remote]);
	git(run.repo, [
		"push",
		"--quiet",
		"origin",
		"base:refs/heads/main",
		"HEAD:refs/heads/topic",
	]);
	git(run.repo, ["fetch", "--quiet", "origin", "main"]);
	const key = join(directory("signoff-key"), "key.pem");
	writeFileSync(key, run.privateKey.export({ type: "pkcs8", format: "pem" }), {
		mode: 0o600,
	});
	const bin = directory("signoff-bin");
	const prDir = directory("signoff-pr");
	const baseRepo = {
		id: 1,
		name: "app",
		full_name: "acme/app",
		owner: { login: "acme" },
	};
	const forkRepo = {
		id: 2,
		name: "app",
		full_name: "contributor/app",
		owner: { login: "contributor" },
	};
	const baseSha = git(run.repo, ["rev-parse", "refs/remotes/origin/main"]);
	const pull = (headRepo: typeof baseRepo) => ({
		number: 17,
		state: "open",
		base: { ref: "main", sha: baseSha, repo: baseRepo },
		head: { ref: "topic", sha: run.head, repo: headRepo },
	});
	for (const [name, value] of Object.entries({
		"pull.json": pull(forkRepo),
		"same-pull.json": pull(baseRepo),
		"closed.json": { ...pull(forkRepo), state: "closed" },
		"base.json": baseRepo,
		"base-branch.json": { name: "main", commit: { sha: baseSha } },
		"fork.json": forkRepo,
		"branch.json": { name: "topic", commit: { sha: run.head } },
	}))
		writeFileSync(join(prDir, name), JSON.stringify(value));
	writeFileSync(
		join(bin, "gh"),
		`#!/bin/sh
if [ "$1" = repo ]; then
  printf '%s\n' "$@" >> "$HOBO_SIGNOFF_TEST_REPO_CALLS"
  case " $* " in
    *" -- "*) name="\${HOBO_SIGNOFF_TEST_BASE_REPO:-acme/app}" ;;
    *) name="\${HOBO_SIGNOFF_TEST_SELECTED_REPO:-acme/app}" ;;
  esac
  host="\${HOBO_SIGNOFF_TEST_HOST:-github.com}"
  printf '{"nameWithOwner":"%s","url":"https://%s/%s"}\\n' "$name" "$host" "$name"
  exit 0
fi
if [ "$1" = pr ]; then
  printf '%s\n' "$*" >> "$HOBO_SIGNOFF_TEST_REPO_CALLS"
  [ "\${HOBO_SIGNOFF_TEST_PR:-0}" = 1 ] || exit 1
  echo 17; exit 0
fi
if [ "$1" = api ] && [ "$2" = graphql ]; then
  [ -n "\${HOBO_SIGNOFF_QUEUE:-}" ] || exit 1
  count=0
  [ ! -f "$HOBO_SIGNOFF_PR_DIR/queue-count" ] || read -r count < "$HOBO_SIGNOFF_PR_DIR/queue-count"
  count=$((count + 1)); printf '%s\\n' "$count" > "$HOBO_SIGNOFF_PR_DIR/queue-count"
  if [ -n "\${HOBO_SIGNOFF_QUEUE_CHANGE_AT:-}" ] && [ "$count" -ge "$HOBO_SIGNOFF_QUEUE_CHANGE_AT" ]; then
    printf '%s\\n' '{"data":{"repository":{"pullRequest":null}}}'
  else cat "$HOBO_SIGNOFF_QUEUE"; fi
  exit 0
fi
if [ "$1" = api ] && [ "$2" = --hostname ]; then
  [ "\${HOBO_SIGNOFF_TEST_PR:-0}" = 1 ] || exit 1
  case "$4" in
    'repos/{owner}/{repo}/pulls/17')
      count=0
      [ ! -f "$HOBO_SIGNOFF_PR_DIR/count" ] || read -r count < "$HOBO_SIGNOFF_PR_DIR/count"
      count=$((count + 1)); printf '%s\n' "$count" > "$HOBO_SIGNOFF_PR_DIR/count"
      if [ -n "\${HOBO_SIGNOFF_PR_DIRTY_AT:-}" ] && [ "$count" -eq "$HOBO_SIGNOFF_PR_DIRTY_AT" ]; then touch "$HOBO_SIGNOFF_TEST_REPO_DIR/changed-during-proof"; fi
      if [ -n "\${HOBO_SIGNOFF_PR_CLOSE_AT:-}" ] && [ "$count" -ge "$HOBO_SIGNOFF_PR_CLOSE_AT" ]; then cat "$HOBO_SIGNOFF_PR_DIR/closed.json"
      elif [ "\${HOBO_SIGNOFF_PR_SAME:-0}" = 1 ]; then cat "$HOBO_SIGNOFF_PR_DIR/same-pull.json"
      else cat "$HOBO_SIGNOFF_PR_DIR/pull.json"; fi ;;
    'repos/{owner}/{repo}/branches/main') cat "$HOBO_SIGNOFF_PR_DIR/base-branch.json" ;;
    'repos/{owner}/{repo}'|'repos/acme/app') cat "$HOBO_SIGNOFF_PR_DIR/base.json" ;;
    'repos/contributor/app') cat "$HOBO_SIGNOFF_PR_DIR/fork.json" ;;
    'repos/contributor/app/branches/topic'|'repos/acme/app/branches/topic') cat "$HOBO_SIGNOFF_PR_DIR/branch.json" ;;
    *) exit 1 ;;
  esac
  exit 0
fi
if [ "$1" = api ]; then
  printf '%s\n' "$@" >> "$HOBO_SIGNOFF_TEST_API_CALLS"
  if [ "\${HOBO_SIGNOFF_TEST_API_FAIL:-0}" = 1 ]; then exit 1; fi
  case "$2" in
    */branches/gh-readonly-queue%2F*) printf '%s\\n' "$HOBO_SIGNOFF_TEST_GH_HEAD"; exit 0 ;;
    */branches/topic)
      if [ "\${HOBO_SIGNOFF_TEST_HEAD_FAIL:-0}" = 1 ]; then exit 1; fi
      printf '%s\\n' "$HOBO_SIGNOFF_TEST_GH_HEAD"; exit 0 ;;
  esac
  if [ -n "\${HOBO_SIGNOFF_TEST_GH_BASE:-}" ]; then printf '%s\\n' "$HOBO_SIGNOFF_TEST_GH_BASE"; else git rev-parse refs/remotes/origin/main; fi
  exit 0
fi
if [ "\${HOBO_SIGNOFF_REQUIRE_REMOTE_REF:-0}" = 1 ] && [ -z "$(git branch -r --contains "$4")" ]; then
  echo 'commit is not on a remote-tracking ref' >&2
  exit 1
fi
if [ "\${HOBO_SIGNOFF_REQUIRE_REMOTE_REF:-0}" = 1 ]; then
  printf '%s\\n' "$PWD" > "$HOBO_SIGNOFF_TEST_CWD"
  printf '%s\\n%s\\n' "$(git config user.name)" "$(git config signoff.url)" > "$HOBO_SIGNOFF_TEST_CONFIG"
fi
printf '%s\\n' "$@" > "$HOBO_SIGNOFF_TEST_CALLS"
printf '%s\\n%s\\n' "$GH_HOST" "$GH_REPO" > "$HOBO_SIGNOFF_TEST_ENV"
if [ "\${HOBO_SIGNOFF_BREAK_CLEANUP:-0}" = 1 ]; then
  if [ "$(id -u)" = 0 ]; then
    : > objects/info/hobo-hold && chattr +i objects/info/hobo-hold
  else
    chmod 000 objects/info
  fi
fi
exit "\${HOBO_SIGNOFF_TEST_EXIT:-0}"
`,
		{ mode: 0o755 },
	);
	const calls = join(directory("signoff-calls"), "calls");
	const ghEnv = join(directory("signoff-env"), "env");
	const repoCalls = join(directory("signoff-repo-calls"), "calls");
	const apiCalls = join(directory("signoff-api-calls"), "calls");
	const signoffCwd = join(directory("signoff-cwd"), "cwd");
	const signoffConfig = join(directory("signoff-config"), "config");
	const sharedTemp = directory("signoff-temp");
	const environment = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
		...process.env,
		TMPDIR: sharedTemp,
		PATH: `${bin}:${process.env.PATH ?? ""}`,
		GH_HOST: "github.com",
		GH_REPO: "acme/app",
		HOBO_CI_ATTESTOR_KEY: key,
		HOBO_SIGNOFF_TEST_CALLS: calls,
		HOBO_SIGNOFF_TEST_ENV: ghEnv,
		HOBO_SIGNOFF_TEST_REPO_CALLS: repoCalls,
		HOBO_SIGNOFF_TEST_API_CALLS: apiCalls,
		HOBO_SIGNOFF_TEST_GH_HEAD: run.head,
		HOBO_SIGNOFF_TEST_CWD: signoffCwd,
		HOBO_SIGNOFF_TEST_CONFIG: signoffConfig,
		HOBO_SIGNOFF_PR_DIR: prDir,
		HOBO_SIGNOFF_TEST_REPO_DIR: run.repo,
		...extra,
	});
	const command = (args: string[] = [], extra: NodeJS.ProcessEnv = {}) => {
		rmSync(join(prDir, "count"), { force: true });
		rmSync(join(prDir, "queue-count"), { force: true });
		return spawnSync(
			process.execPath,
			[
				"--experimental-strip-types",
				"--no-warnings",
				script,
				"signoff",
				...args,
			],
			{
				cwd: run.repo,
				encoding: "utf8",
				env: environment(extra),
			},
		);
	};
	return {
		...run,
		...outcome,
		calls,
		ghEnv,
		repoCalls,
		apiCalls,
		signoffCwd,
		signoffConfig,
		bin,
		prDir,
		environment,
		command,
	};
}

export function rebindToChangedHead(
	run: Awaited<ReturnType<typeof signoffFixture>>,
	files: Readonly<Record<string, string>>,
) {
	const head = commit(run.repo, files);
	const statement = {
		...run.envelope.statement,
		head,
		tree: git(run.repo, ["rev-parse", "HEAD^{tree}"]),
	};
	writeFileSync(
		run.file,
		JSON.stringify(signStatement(statement, run.privateKey)),
	);
	git(run.repo, ["push", "--quiet", "origin", "HEAD:refs/heads/topic"]);
	return run.command([`--file=${run.file}`], {
		HOBO_SIGNOFF_TEST_GH_HEAD: head,
	});
}
