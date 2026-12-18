import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadLanes } from "../ci/ci-lanes.mts";
import {
	anyPathMatchesReleaseHoboFilters,
	loadReleasePathFilters,
} from "../lib/release-path-filters.mts";
import {
	lastReleaseTag,
	releaseScopeBetween,
	releaseScopeSinceLastRelease,
} from "../release/check-release-relevant-push.mts";

const repos: string[] = [];
afterEach(() => {
	for (const dir of repos.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

function gitEnv(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env };
	for (const name of [
		"GIT_DIR",
		"GIT_WORK_TREE",
		"GIT_INDEX_FILE",
		"GIT_COMMON_DIR",
		"GIT_OBJECT_DIRECTORY",
		"GIT_ALTERNATE_OBJECT_DIRECTORIES",
		"GIT_NAMESPACE",
		"GIT_PREFIX",
		"GIT_QUARANTINE_PATH",
	])
		delete env[name];
	return env;
}

function repo() {
	const dir = mkdtempSync(join(tmpdir(), "hobo-release-scope-"));
	repos.push(dir);
	const gitWithInput = (input: string | undefined, ...args: string[]) => {
		const run = spawnSync("git", args, {
			cwd: dir,
			encoding: "utf8",
			input,
			env: {
				...gitEnv(),
				GIT_CONFIG_GLOBAL: "/dev/null",
				GIT_CONFIG_NOSYSTEM: "1",
			},
		});
		if (run.status !== 0)
			throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
		return run.stdout.trim();
	};
	const git = (...args: string[]) => gitWithInput(undefined, ...args);
	git("init", "-q", "-b", "main");
	git("config", "user.email", "t@example.com");
	git("config", "user.name", "t");
	git("config", "tag.gpgSign", "false");
	git("config", "commit.gpgSign", "false");
	const commit = (path: string) => {
		const file = join(dir, path);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, `${path} ${Math.random()}\n`);
		git("add", "-A");
		git("commit", "-q", "-m", `change ${path}`);
		return git("rev-parse", "HEAD");
	};
	return { dir, git, gitWithInput, commit };
}

describe("main train release scope", () => {
	it("reads a file list since the last release larger than the default child output buffer", () => {
		const { dir, git, gitWithInput, commit } = repo();
		commit("README.md");
		git("tag", "-a", "v0.0.0-alpha.5", "-m", "release");
		const longPathSegment = "x".repeat(180);
		const blob = gitWithInput("fixture\n", "hash-object", "-w", "--stdin");
		const largeDiffIndexEntries = Array.from(
			{ length: 6000 },
			(_, index) => `100644 ${blob}\tbulk/${longPathSegment}/${index}.txt\n`,
		).join("");
		gitWithInput(
			`${largeDiffIndexEntries}100644 ${blob}\tapps/site/index.html\n`,
			"update-index",
			"--add",
			"--index-info",
		);
		const tree = git("write-tree");
		const head = git("commit-tree", tree, "-p", "HEAD", "-m", "large change");
		git("update-ref", "HEAD", head);
		const listed = spawnSync(
			"git",
			["diff", "--name-only", "-z", "v0.0.0-alpha.5", head],
			{ cwd: dir, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
		);
		expect(listed.stdout.length).toBeGreaterThan(1024 * 1024);
		expect(releaseScopeSinceLastRelease(dir, head)).toMatchObject({
			run: true,
			from: "v0.0.0-alpha.5",
		});
	}, 60_000);

	it("releases a change whose own CI run never finished, once a later commit goes green", () => {
		const { dir, git, commit } = repo();
		commit("README.md");
		git("tag", "-a", "v0.0.0-alpha.5", "-m", "release");
		commit("apps/site/index.html");
		const head = commit(".github/ISSUE_TEMPLATE/notes.md");
		expect(releaseScopeBetween(dir, `${head}^`, head).run).toBe(false);
		const scope = releaseScopeSinceLastRelease(dir, head);
		expect(scope).toMatchObject({ run: true, from: "v0.0.0-alpha.5" });
		expect(scope.reason).toBe("release paths changed since v0.0.0-alpha.5");
	});

	it("skips when nothing on a release path changed since the last release", () => {
		const { dir, git, commit } = repo();
		commit("apps/site/index.html");
		git("tag", "-a", "v0.0.0-alpha.5", "-m", "release");
		const head = commit(".github/ISSUE_TEMPLATE/notes.md");
		expect(releaseScopeSinceLastRelease(dir, head)).toMatchObject({
			run: false,
			from: "v0.0.0-alpha.5",
		});
	});

	it("skips a commit that is itself already released", () => {
		const { dir, git, commit } = repo();
		const head = commit("apps/site/index.html");
		git("tag", "v0.0.0-alpha.6");
		expect(releaseScopeSinceLastRelease(dir, head).run).toBe(false);
	});

	it("measures from the newest release tag, and ignores sdk-v and cli-v tags", () => {
		const { dir, git, commit } = repo();
		commit("apps/site/a.html");
		git("tag", "v0.0.0-alpha.5");
		commit("apps/site/b.html");
		git("tag", "v0.0.0-alpha.6");
		commit("scripts/ci/push-release-thing.mts");
		git("tag", "sdk-v1.0.0");
		const head = commit(".github/ISSUE_TEMPLATE/notes.md");
		expect(lastReleaseTag(dir, head)).toBe("v0.0.0-alpha.6");
		expect(releaseScopeSinceLastRelease(dir, head)).toMatchObject({
			run: true,
			from: "v0.0.0-alpha.6",
		});
	});

	it("releases when no release tag is in the history, even if tags exist elsewhere", () => {
		const { dir, git, commit } = repo();
		commit("README.md");
		git("checkout", "-q", "--orphan", "old");
		commit("apps/site/old.html");
		git("tag", "v0.0.0-alpha.2");
		git("checkout", "-q", "main");
		const head = commit(".github/ISSUE_TEMPLATE/notes.md");
		expect(lastReleaseTag(dir, head)).toBeUndefined();
		expect(releaseScopeSinceLastRelease(dir, head)).toMatchObject({
			run: true,
			reason: `no release tag (v[0-9]*) in the history of ${head}`,
		});
	});

	it("names a revision it cannot read instead of releasing", () => {
		const { dir, commit } = repo();
		commit("README.md");
		expect(() => lastReleaseTag(dir, "no-such-rev")).toThrow(
			/not a commit: no-such-rev/,
		);
	});

	it("reads a repository with no tags at all as never released", () => {
		const { dir, commit } = repo();
		const head = commit("README.md");
		expect(lastReleaseTag(dir, head)).toBeUndefined();
	});

	it("refuses a shallow checkout, whose missing history would hide the tags", () => {
		const { dir, git, commit } = repo();
		commit("apps/site/a.html");
		git("tag", "v0.0.0-alpha.5");
		commit("docs/b.md");
		const shallow = mkdtempSync(join(tmpdir(), "hobo-release-shallow-"));
		repos.push(shallow);
		const clone = spawnSync(
			"git",
			["clone", "-q", "--depth=1", `file://${dir}`, shallow],
			{ encoding: "utf8" },
		);
		expect(clone.status, clone.stderr).toBe(0);
		expect(() => releaseScopeSinceLastRelease(shallow, "HEAD")).toThrow(
			/checkout is shallow/,
		);
	});
});

describe("as the release workflow runs it", () => {
	const root = join(import.meta.dirname, "..", "..");
	const workflow = readFileSync(
		join(root, ".github/workflows/release-hobo.yml"),
		"utf8",
	);
	function job(id: string): string {
		const start = workflow.indexOf(`\n  ${id}:\n`);
		expect(start, id).toBeGreaterThan(-1);
		const rest = workflow.slice(start + 1);
		const end = rest.slice(1).search(/\n {2}[A-Za-z0-9_-]+:\n/);
		return end < 0 ? rest : rest.slice(0, end + 1);
	}
	function jobIf(id: string): string {
		expect(job(id)).toContain(
			`    if: \${{ !cancelled() && needs.relay-${id}.result == 'success' }}\n`,
		);
		expect(job(id)).toContain(
			`    runs-on: \${{ needs.relay-${id}.outputs.runner }}\n`,
		);
		const body = job(`relay-${id}`);
		const start = body.indexOf("if: >-");
		expect(start, `relay-${id}: job-level if`).toBeGreaterThan(-1);
		const permissions = body.indexOf("permissions:", start);
		expect(
			permissions,
			`relay-${id}: permissions after the job-level if`,
		).toBeGreaterThan(-1);
		return body.slice(start, permissions);
	}

	const releaseLanes = [
		"release-contract",
		"release-pages-browser-wit-smoke",
	] as const;
	function lane(id: string) {
		const found = loadLanes(join(root, "scripts/ci/lanes")).find(
			(candidate) => candidate.id === id,
		);
		expect(found, id).toBeDefined();
		if (!found) throw new Error(`missing lane ${id}`);
		return found;
	}

	it("includes SDK bundle sources and tests in the release scope", () => {
		const filters = loadReleasePathFilters(root);
		for (const path of [
			"scripts/release/sdk-package-list.mts",
			"scripts/release/distributions.mts",
			"scripts/release/bundle-distribution.mts",
			"scripts/release/sdk-artifact-manifest.mts",
			"scripts/test/build-release-oci-image-bootstrap.test.ts",
			"scripts/lib/release-oci-disk-guard.mts",
			"scripts/test/build-release-oci-image-disk-guard.test.ts",
			"scripts/lib/runner-job-disk-prune.mts",
			"scripts/ci/runner-job-disk-prune.mts",
			"scripts/release/verify-cli-sdk-artifacts.mts",
			"scripts/release/cli-sdk-acceptance-child.mts",
			"scripts/release/financial-sdk-acceptance-child.mts",
			"scripts/release/iac-sdk-acceptance-child.mts",
			"scripts/release/fixtures/financial-sdk-scenario.json",
			"scripts/ci/vendor-runtime-grounding.mts",
			"scripts/test/verify-cli-sdk-artifacts.test.ts",
			".github/workflows/release-hobo.yml",
			"scripts/ci/lanes/release-contract.sh",
			"scripts/ci/lanes/release-realize.json",
			"scripts/ci/lanes/release-pages-browser-wit-smoke.sh",
		])
			expect(anyPathMatchesReleaseHoboFilters([path], filters), path).toBe(
				true,
			);
		expect(
			anyPathMatchesReleaseHoboFilters(["docs/unrelated.md"], filters),
		).toBe(false);
		for (const id of releaseLanes) {
			const entry = lane(id);
			expect(entry.paths, id).toEqual(filters);
			expect(entry.events, id).toEqual(
				id === "release-contract"
					? expect.arrayContaining(["pull_request", "merge_group"])
					: ["workflow_dispatch"],
			);
		}
	});

	it("asks since the last release, from the green commit", () => {
		expect(workflow).toMatch(
			/check-release-relevant-push\.mts \\\n\s+--since-last-release \\\n\s+--to "\$GITHUB_SHA" \\\n\s+--github-output "\$GITHUB_OUTPUT"/,
		);
		expect(workflow).not.toMatch(/--from "\$\{head_sha\}\^"/);
	});

	it("serializes scheduled promotions by ref", () => {
		expect(workflow).toContain(`concurrency:
  group: hobo-release-\${{ github.event_name }}-\${{ github.ref }}
  cancel-in-progress: false`);
	});

	it("keeps publishing jobs out of a merge_group run the queue can cancel", () => {
		const publishAllowances = {
			"release-hobo-cli":
				/needs\.release-main-train-gate\.outputs\.run == 'true'|startsWith\(github\.ref, 'refs\/tags\/(?:sdk|cli)-v'\)|github\.event_name == 'workflow_dispatch'/u,
			"release-oci-build-tag":
				/needs\.release-main-train-gate\.outputs\.run == 'true'|startsWith\(github\.ref, 'refs\/tags\/(?:sdk|cli)-v'\)|github\.event_name == 'workflow_dispatch'/u,
			"release-oci-build-cli":
				/needs\.release-main-train-gate\.outputs\.run == 'true'|startsWith\(github\.ref, 'refs\/tags\/(?:sdk|cli)-v'\)|github\.event_name == 'workflow_dispatch'/u,
			"release-publish":
				/needs\.release-main-train-gate\.outputs\.run == 'true'|startsWith\(github\.ref, 'refs\/tags\/(?:sdk|cli)-v'\)|github\.event_name == 'workflow_dispatch'/u,
			"release-publish-cli":
				/needs\.release-main-train-gate\.outputs\.run == 'true'|startsWith\(github\.ref, 'refs\/tags\/(?:sdk|cli)-v'\)|github\.event_name == 'workflow_dispatch'/u,
			"release-npm":
				/needs\.release-main-train-gate\.outputs\.run == 'true'|startsWith\(github\.ref, 'refs\/tags\/sdk-v'\)|github\.event_name == 'workflow_dispatch'/u,
			"release-qualify":
				/needs\.release-main-train-gate\.outputs\.run == 'true'/u,
			"release-tag": /needs\.release-main-train-gate\.outputs\.run == 'true'/u,
			"release-github":
				/startsWith\(github\.ref, 'refs\/tags\/(?:sdk|cli)-v'\)/u,
		} as const;
		for (const [id, allowance] of Object.entries(publishAllowances)) {
			const condition = jobIf(id).replace(/^if: >-\n/u, "");
			expect(
				condition,
				`${id}: publish jobs must be gated by route success`,
			).toMatch(/needs\.route\.result == 'success'/u);
			for (const event of [
				"merge_group",
				"pull_request",
				"pull_request_target",
			]) {
				expect(
					condition,
					`${id}: a cancelled merge-group or untrusted pull-request run must not publish`,
				).not.toMatch(new RegExp(`github\\.event_name == '${event}'`, "u"));
			}
			expect(
				condition,
				`${id}: an explicit trusted event alternative must be the only way past the gate`,
			).toMatch(allowance);
		}
		expect(
			jobIf("release-github"),
			"an independent tag release still requires this run's publish",
		).toContain("needs.release-publish.result == 'success'");
		expect(workflow).not.toMatch(/\n {2}(?:pull_request|merge_group):/u);
		expect(lane("release-contract").events).toEqual([
			"pull_request",
			"merge_group",
			"merge_group_reused",
		]);
		for (const id of ["release-pages-browser-wit-smoke", "release-oci-live"])
			expect(lane(id).events, id).toEqual(["workflow_dispatch"]);
		expect(
			lane("release-realize").privileged,
			"the offline realize proof holds no credential it could publish with",
		).toBeNull();
	});

	it("qualifies the exact scheduled main revision before production can run", () => {
		const fabric = readFileSync(".github/workflows/hobo-ci.yml", "utf8");
		expect(fabric).not.toMatch(/^ {2}schedule:/mu);
		expect(workflow.match(/^ {4}- cron: .+$/gmu)).toEqual([
			'    - cron: "17 3 * * *"',
		]);
		expect(workflow).not.toContain("workflow_run");
		const gate = job("release-main-train-gate");
		expect(gate).toContain("ref: ${{ github.sha }}");
		expect(gate).toContain('test "$(git rev-parse HEAD)" = "$GITHUB_SHA"');
		expect(gate).toContain("--since-last-release");
		const qualify = job("release-qualify");
		expect(qualify).toContain("ref: ${{ github.sha }}");
		expect(qualify).toContain('test "$(git rev-parse HEAD)" = "$GITHUB_SHA"');
		expect(qualify).toContain("betterleaks-main-scan.mts --range");
		expect(qualify.indexOf("pnpm run test:unit")).toBeGreaterThan(0);
		expect(jobIf("release-qualify")).toContain(
			"github.event_name == 'schedule'",
		);
		for (const id of [
			"release-publish",
			"release-publish-cli",
			"release-service-images",
			"release-npm",
		]) {
			expect(
				jobIf(id),
				`${id} publishes only after the scheduled revision qualifies`,
			).toContain(
				"(needs.release-qualify.result == 'success' || github.event_name != 'schedule')",
			);
		}
		expect(jobIf("release-hobo-cli")).toContain(
			"needs.release-main-train-gate.result == 'success'",
		);
		expect(job("relay-route")).toContain("github.ref == 'refs/heads/main'");
	});

	it("fetches release tags for the release scope gate without redundant image-base fetches", () => {
		const gate = job("release-main-train-gate");
		const checkoutAt = gate.indexOf("uses: actions/checkout@");
		const preflightAt = gate.indexOf(
			"- uses: $/.github/actions/ci-runner-preflight",
		);
		expect(checkoutAt).toBeGreaterThan(-1);
		expect(preflightAt).toBeGreaterThan(checkoutAt);
		const checkout = gate.slice(checkoutAt, preflightAt);
		expect(
			checkout,
			"git describe needs the tags a sparse build omits",
		).toContain("fetch-depth: 0");
		expect(checkout).toContain("fetch-tags: true");
		for (const id of [
			"release-oci-build-tag",
			"release-oci-build-cli",
			"release-publish",
			"release-publish-cli",
		] as const) {
			expect(job(id)).not.toContain("scripts/ci/fetch-release-turbo-base.mts");
		}
	});

	it("still evaluates main-train relevance when runner routing fails", () => {
		expect(jobIf("release-main-train-gate")).toContain(
			"(needs.route.result == 'success' || needs.route.result == 'failure')",
		);
	});

	it("writes run= for the gate under plain node", () => {
		const out = join(
			mkdtempSync(join(tmpdir(), "hobo-release-output-")),
			"out",
		);
		repos.push(dirname(out));
		writeFileSync(out, "");
		const run = spawnSync(
			process.execPath,
			[
				"--no-warnings",
				"scripts/release/check-release-relevant-push.mts",
				"--from",
				"HEAD",
				"--to",
				"HEAD",
				"--github-output",
				out,
			],
			{ cwd: root, encoding: "utf8" },
		);
		expect(run.stderr).toBe("");
		expect(run.status).toBe(0);
		expect(readFileSync(out, "utf8")).toBe("run=false\nfrom=HEAD\n");
	});
});
