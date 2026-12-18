import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitRepositoryEnvironment } from "@hobo/ci-agent-core/git";
import { createGithubAppTransport } from "@hobo/ci-gh-actions/cli-serve";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { scriptedEngine } from "../../../../ci/agent/test/fixtures/engine.js";
import { parseAgentConfig } from "../src/config.js";
import { startAgentDaemonFromEnvironment } from "../src/daemon-main.js";
import { createRelayAgent } from "../src/relay.js";
import {
	type EmulatedGithub,
	startEmulatedGithub,
} from "./support/emulated-github.js";

const BASE = "one\ntwo\nthree\nfour\nfive\n";
const QUEUE_LABEL = "hobo-queue";

it("keeps Git hook repository and index settings out of its temporary remote", async () => {
	const outer = mkdtempSync(join(tmpdir(), "hobo-emulated-outer-"));
	const previousDir = process.env.GIT_DIR;
	const previousIndex = process.env.GIT_INDEX_FILE;
	let github: EmulatedGithub | undefined;
	try {
		execFileSync("git", ["init", "--quiet", outer], {
			env: gitRepositoryEnvironment(),
		});
		process.env.GIT_DIR = join(outer, ".git");
		process.env.GIT_INDEX_FILE = join(outer, "outer-index");
		github = await startEmulatedGithub({ owner: "hobo-labs", name: "hobo" });
		github.commit("main", { "own.txt": "emulated\n" });
		await github.syncGitToGithub();
		const bare = execFileSync("git", ["config", "--local", "core.bare"], {
			cwd: outer,
			encoding: "utf8",
			env: gitRepositoryEnvironment(),
		}).trim();
		expect(bare).toBe("false");
		expect(github.branchSha("main")).toMatch(/^[a-f0-9]{40}$/u);
	} finally {
		if (previousDir === undefined) delete process.env.GIT_DIR;
		else process.env.GIT_DIR = previousDir;
		if (previousIndex === undefined) delete process.env.GIT_INDEX_FILE;
		else process.env.GIT_INDEX_FILE = previousIndex;
		await github?.close();
		rmSync(outer, { recursive: true, force: true });
	}
});

describe("the agent against an emulated GitHub", { timeout: 120_000 }, () => {
	let github: EmulatedGithub;
	let state: string;
	beforeEach(async () => {
		github = await startEmulatedGithub({ owner: "hobo-labs", name: "hobo" });
		state = mkdtempSync(join(tmpdir(), "hobo-emulated-agent-"));
		github.commit("main", { "a.txt": BASE, "b.txt": "b\n" });
		await github.syncGitToGithub();
	});
	afterEach(async () => {
		await github.close();
		rmSync(state, { recursive: true, force: true });
	});

	const appTransport = () =>
		createGithubAppTransport({
			appId: github.appId,
			privateKey: github.privateKey,
			fetch: github.fetch,
		});

	const resolveByTakingBoth = () =>
		scriptedEngine((request) =>
			request.regions.map((region) => ({
				id: region.id,
				resolution: region.ours + region.theirs,
				confidence: 0.95,
			})),
		);

	function relayAgentInApplyMode(engines: ReturnType<typeof scriptedEngine>[]) {
		const transport = appTransport();
		return createRelayAgent({
			config: parseAgentConfig(
				JSON.stringify({
					mode: "apply",
					engines: [{ id: "m", kind: "gateway", model: "openai/gpt-5.1" }],
				}),
			),
			connections: async () => [
				{
					repository: github.repository,
					installationId: github.installationId,
				},
			],
			token: (installation) => transport.installationToken(installation),
			stateDirectory: join(state, "agent"),
			engines,
			fetch: github.fetch,
			remoteUrl: () => github.remote,
		});
	}

	async function labelledPullRequest(
		branch: string,
		files: Record<string, string>,
	) {
		github.commit(branch, files, "main");
		const number = await github.openPullRequest(branch);
		await github.label(number, QUEUE_LABEL);
		return number;
	}

	it("daemon: finds the App installation, mints its token, and enqueues clean work in label order", async () => {
		const first = await labelledPullRequest("pr-c", { "c.txt": "c\n" });
		const second = await labelledPullRequest("pr-d", { "d.txt": "d\n" });
		await github.requireStatusChecks("main", ["test"]);
		const config = join(state, "ci.json");
		writeFileSync(
			config,
			JSON.stringify({
				agent: {
					mode: "apply",
					engines: [{ id: "m", kind: "gateway", model: "openai/gpt-5.1" }],
				},
			}),
		);
		const logs: Record<string, string | number>[] = [];
		const daemon = await startAgentDaemonFromEnvironment(
			{
				HOBO_CI_AGENT_CONFIG: config,
				HOBO_CI_AGENT_DIR: join(state, "agent"),
				HOBO_CI_AGENT_REPOSITORIES: github.repository,
			},
			{
				github: appTransport(),
				fetch: github.fetch,
				remoteUrl: () => github.remote,
				log: (entry) => logs.push({ ...entry }),
			},
		);
		try {
			const [report] = await daemon.once();
			expect(report?.enqueued).toEqual([first, second]);
			expect(github.mergeQueue.map((entry) => entry.number)).toEqual([
				first,
				second,
			]);
			expect(github.mergeQueue.map((entry) => entry.headSha)).toEqual([
				github.branchSha("pr-c"),
				github.branchSha("pr-d"),
			]);
			const [again] = await daemon.once();
			expect(again?.enqueued).toEqual([]);
			expect(github.mergeQueue).toHaveLength(2);
			expect(new Set(github.graphqlRequests)).toEqual(
				new Set([
					"HoboAgentDefaultBranch",
					"HoboAgentQueue",
					"HoboAgentBaseProtection",
					"HoboAgentEnqueue",
				]),
			);
			expect(
				logs.filter((entry) => entry.event === "agent.installation_missing"),
			).toEqual([]);
		} finally {
			await daemon.stop();
		}
	});

	it("relay agent: resolves a base conflict on the branch, repairs from check annotations, then enqueues", async () => {
		const number = await labelledPullRequest("pr-a", {
			"a.txt": BASE.replace("two", "TWO from the pull request"),
		});
		github.commit("main", { "a.txt": BASE.replace("two", "TWO from main") });
		await github.requireStatusChecks("main", ["test"]);
		const engine = scriptedEngine((request) =>
			request.regions.map((region) => ({
				id: region.id,
				resolution: request.previous
					? "TWO from main and the pull request\n"
					: region.ours + region.theirs,
				confidence: 0.95,
			})),
		);
		const transport = appTransport();
		const agent = createRelayAgent({
			config: parseAgentConfig(
				JSON.stringify({
					mode: "apply",
					engines: [{ id: "m", kind: "gateway", model: "openai/gpt-5.1" }],
				}),
			),
			connections: async () => [
				{
					repository: github.repository,
					installationId: github.installationId,
				},
			],
			token: (installation) => transport.installationToken(installation),
			stateDirectory: join(state, "agent"),
			engines: [engine],
			fetch: github.fetch,
			remoteUrl: () => github.remote,
		});
		try {
			const [resolved] = await agent.pass();
			const resolution = resolved?.resolutions[0]?.commitSha ?? "";
			expect(github.branchSha("pr-a")).toBe(resolution);
			expect(resolved?.enqueued).toEqual([]);
			const [comment] = await github.comments(number);
			expect(comment?.user.login).toBe("hobo-ci[bot]");
			expect(comment?.body).toContain(resolution);

			await github.completeCheck(resolution, "failure", {
				title: "1 failing test",
				summary: "vitest exited 1",
				annotations: [
					{ path: "a.txt", line: 2, message: "expected one line two" },
				],
			});
			const [repaired] = await agent.pass();
			expect(engine.requests[1]?.previous?.checkFailures).toContain(
				"a.txt:2 expected one line two",
			);
			const repair = repaired?.resolutions[0]?.commitSha ?? "";
			expect(github.branchSha("pr-a")).toBe(repair);
			expect(github.mergeQueue).toEqual([]);

			await github.completeCheck(repair, "success", {
				title: "passed",
				summary: "ok",
			});
			const [enqueued] = await agent.pass();
			expect(enqueued?.enqueued).toEqual([number]);
			expect(github.mergeQueue).toMatchObject([{ number, headSha: repair }]);
			expect(await github.comments(number)).toHaveLength(2);
		} finally {
			agent.close();
		}
	});

	it("relay agent: without required checks, only suggests, on a branch of its own", async () => {
		const number = await labelledPullRequest("pr-b", {
			"a.txt": BASE.replace("two", "TWO from the pull request"),
		});
		github.commit("main", { "a.txt": BASE.replace("two", "TWO from main") });
		const head = github.branchSha("pr-b");
		const transport = appTransport();
		const agent = createRelayAgent({
			config: parseAgentConfig(
				JSON.stringify({
					mode: "apply",
					engines: [{ id: "m", kind: "gateway", model: "openai/gpt-5.1" }],
				}),
			),
			connections: async () => [
				{
					repository: github.repository,
					installationId: github.installationId,
				},
			],
			token: (installation) => transport.installationToken(installation),
			stateDirectory: join(state, "agent"),
			engines: [
				scriptedEngine((request) =>
					request.regions.map((region) => ({
						id: region.id,
						resolution: region.ours + region.theirs,
						confidence: 0.95,
					})),
				),
			],
			fetch: github.fetch,
			remoteUrl: () => github.remote,
		});
		try {
			const [report] = await agent.pass();
			expect(report?.applyWithheld).toBe(true);
			expect(github.branchSha("pr-b")).toBe(head);
			const candidate = `hobo-agent/resolve/${number}-${head.slice(0, 8)}`;
			await github.syncGitToGithub();
			const branch = await github.rest<{ commit: { sha: string } }>(
				"GET",
				`/repos/${github.repository}/branches/${candidate}`,
			);
			expect(branch.json.commit.sha).toBe(report?.resolutions[0]?.commitSha);
			expect(github.mergeQueue).toEqual([]);
			expect(await github.comments(number)).toHaveLength(1);
		} finally {
			agent.close();
		}
	});

	it("relay agent: required checks set only by a ruleset are enough to apply", async () => {
		await labelledPullRequest("pr-r", {
			"a.txt": BASE.replace("two", "TWO from the pull request"),
		});
		github.commit("main", { "a.txt": BASE.replace("two", "TWO from main") });
		github.requireChecksByRuleset("main", ["test"]);
		const agent = relayAgentInApplyMode([resolveByTakingBoth()]);
		try {
			const [report] = await agent.pass();
			expect(report?.applyWithheld).toBe(false);
			expect(github.branchSha("pr-r")).toBe(report?.resolutions[0]?.commitSha);
		} finally {
			agent.close();
		}
	});

	it("relay agent: waits for a re-run, without a repair, when checks failed only for infrastructure", async () => {
		const number = await labelledPullRequest("pr-i", {
			"a.txt": BASE.replace("two", "TWO from the pull request"),
		});
		github.commit("main", { "a.txt": BASE.replace("two", "TWO from main") });
		await github.requireStatusChecks("main", ["test"]);
		const engine = resolveByTakingBoth();
		const agent = relayAgentInApplyMode([engine]);
		try {
			const [resolved] = await agent.pass();
			const resolution = resolved?.resolutions[0]?.commitSha ?? "";
			const timedOut = await github.completeCheck(resolution, "timed_out", {
				title: "runner timed out",
				summary: "",
			});
			expect(timedOut.status).toBe(201);
			await github.setCommitStatus(
				resolution,
				"ci/legacy",
				"error",
				"agent lost",
			);
			const checksReadBefore = github.graphqlRequests.filter(
				(operation) => operation === "HoboAgentCommitChecks",
			).length;
			const [waiting] = await agent.pass();
			expect(
				github.graphqlRequests.filter(
					(operation) => operation === "HoboAgentCommitChecks",
				).length,
			).toBeGreaterThan(checksReadBefore);
			expect(waiting?.failures).toBe(0);
			expect(engine.requests).toHaveLength(1);
			expect(github.mergeQueue).toEqual([]);
			expect(github.branchSha("pr-i")).toBe(resolution);

			await github.completeCheck(resolution, "success", {
				title: "passed",
				summary: "ok",
			});
			await github.setCommitStatus(resolution, "ci/legacy", "success", "ok");
			const [enqueued] = await agent.pass();
			expect(enqueued?.enqueued).toEqual([number]);
			expect(engine.requests).toHaveLength(1);
			expect(github.mergeQueue).toMatchObject([
				{ number, headSha: resolution },
			]);
		} finally {
			agent.close();
		}
	});
});
