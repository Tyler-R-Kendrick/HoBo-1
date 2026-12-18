import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { createCiAgent } from "@hobo/ci-agent-core/agent";
import { createMemoryJournal } from "@hobo/ci-agent-core/journal";
import { observeQueue } from "@hobo/ci-agent-core/planner";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAiSdkEngine } from "../src/ai-sdk-engine.js";
import { parseAgentConfig } from "../src/config.js";
import { createGitWorkspace, type MergeWorkspace } from "../src/git.js";

const remote = process.env.HOBO_CI_AGENT_LIVE_GITHUB_REMOTE;
const local = process.env.HOBO_CI_AGENT_LIVE_BASE_URL;
const model = process.env.HOBO_CI_AGENT_LIVE_MODEL ?? "local";
const smallLocalModelMinConfidence = 0.5;

const BASE = `export type Price = {
	amount: number;
};

export function total(prices: readonly Price[]): number {
	return prices.reduce((sum, price) => sum + price.amount, 0);
}
`;
const OURS = BASE.replace(
	"	amount: number;\n",
	"	amount: number;\n	currency: string;\n",
);
const THEIRS = BASE.replace(
	"	amount: number;\n",
	"	amount: number;\n	discount?: number;\n",
).replace("sum + price.amount", "sum + price.amount - (price.discount ?? 0)");

describe.skipIf(!remote || !local)(
	"live pass against a GitHub repository",
	{ timeout: 900_000 },
	() => {
		const run = new Date()
			.toISOString()
			.replace(/[^0-9]/g, "")
			.slice(0, 14);
		const prefix = `hobo-agent/live-test/${run}`;
		const number = 900_000 + (Number(run.slice(-5)) % 99_999);
		let author: string;
		let state: string;
		const branchesPushedToGithub: string[] = [];
		const git = (cwd: string, ...args: string[]) =>
			execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
		const remoteSha = (ref: string) =>
			git(author, "ls-remote", "origin", ref).split("\t")[0] ?? "";

		beforeAll(() => {
			author = mkdtempSync(join(tmpdir(), "hobo-live-github-author-"));
			state = mkdtempSync(join(tmpdir(), "hobo-live-github-agent-"));
			git(author, "init", "-q");
			git(author, "remote", "add", "origin", remote ?? "");
			const commit = (text: string, message: string, parent?: string) => {
				writeFileSync(join(author, "price.ts"), text);
				git(author, "add", "price.ts");
				const tree = git(author, "write-tree");
				return git(
					author,
					"-c",
					"user.name=hobo-ci-agent live test",
					"-c",
					"user.email=hobo-ci-agent@users.noreply.github.com",
					"commit-tree",
					tree,
					...(parent ? ["-p", parent] : []),
					"-m",
					message,
				);
			};
			const base = commit(BASE, "ci-agent live test: base");
			const ours = commit(OURS, "ci-agent live test: add currency", base);
			const theirs = commit(THEIRS, "ci-agent live test: add discount", base);
			git(
				author,
				"push",
				"--quiet",
				"origin",
				`${theirs}:refs/heads/${prefix}/base`,
				`${ours}:refs/heads/${prefix}/head`,
			);
			branchesPushedToGithub.push(`${prefix}/base`, `${prefix}/head`);
			const bareCloneLikeTheRelay = () => {
				git(state, "init", "-q", "--bare");
				git(state, "config", "remote.origin.url", remote ?? "");
			};
			bareCloneLikeTheRelay();
		});
		afterAll(() => {
			try {
				if (branchesPushedToGithub.length > 0)
					git(
						author,
						"push",
						"--quiet",
						"origin",
						"--delete",
						...branchesPushedToGithub,
					);
			} finally {
				rmSync(author, { recursive: true, force: true });
				rmSync(state, { recursive: true, force: true });
			}
		});

		it("fetches from GitHub, resolves the conflict, and pushes its merge commit there", async () => {
			const baseSha = remoteSha(`refs/heads/${prefix}/base`);
			const headSha = remoteSha(`refs/heads/${prefix}/head`);
			const config = parseAgentConfig(
				JSON.stringify({
					mode: "suggest",
					engines: [{ id: "live", kind: "gateway", model }],
					budget: { timeoutSeconds: 600 },
					resolution: { minConfidence: smallLocalModelMinConfidence },
				}),
			);
			const workspace = createGitWorkspace({ directory: state });
			const pullRequestHeadReadFromHeadBranch: MergeWorkspace = {
				...workspace,
				fetch: (refs) =>
					workspace.fetch(
						refs.map((ref) =>
							ref === `refs/pull/${number}/head`
								? `refs/heads/${prefix}/head`
								: ref,
						),
					),
			};
			const comments: string[] = [];
			const agent = createCiAgent({
				config,
				queue: {
					baseRequiresChecks: async () => true,
					commitChecks: async () => ({ state: "none", failures: "" }),
					snapshot: async () =>
						observeQueue({
							repository: "live-test/github",
							baseRef: `${prefix}/base`,
							baseSha,
							observedAt: new Date().toISOString(),
							entries: [
								{
									number,
									headSha,
									headRef: `${prefix}/head`,
									baseRef: `${prefix}/base`,
									position: 0,
									enqueuedAt: new Date().toISOString(),
									changedPaths: ["price.ts"],
									started: false,
									fork: false,
								},
							],
						}),
				},
				publisher: {
					comment: async (_, body) => {
						comments.push(body);
					},
					enqueue: async () => {},
				},
				workspace: pullRequestHeadReadFromHeadBranch,
				engines: [
					createAiSdkEngine({
						id: "live",
						modelName: model,
						model: createOpenAICompatible({
							name: "local",
							baseURL: local ?? "",
							supportsStructuredOutputs: false,
						})(model),
					}),
				],
				journal: createMemoryJournal(),
			});

			const report = await agent.tick();
			const [resolution] = report.resolutions;
			expect({
				outcome: resolution?.outcome,
				reason: resolution?.reason,
				engineFailures: report.engineFailures,
				failures: report.failures,
			}).toEqual({
				outcome: "resolved",
				reason: "",
				engineFailures: [],
				failures: 0,
			});
			const published = `refs/heads/hobo-agent/resolve/${number}-${headSha.slice(0, 8)}`;
			const onGithub = remoteSha(published);
			if (onGithub) branchesPushedToGithub.push(published.slice(11));
			expect(onGithub).toBe(resolution?.commitSha);
			const fetchFromGithubNotTheAgentClone = () =>
				git(author, "fetch", "--quiet", "origin", published);
			fetchFromGithubNotTheAgentClone();
			expect(git(author, "log", "-1", "--format=%P", onGithub)).toBe(
				`${headSha} ${baseSha}`,
			);
			const merged = git(author, "show", `${onGithub}:price.ts`);
			const count = (line: string) => `${merged}\n`.split(line).length - 1;
			expect({
				amount: count("\tamount: number;\n"),
				currency: count("\tcurrency: string;\n"),
				discount: count("\tdiscount?: number;\n"),
				total: count("price.amount - (price.discount ?? 0)"),
			}).toEqual({ amount: 1, currency: 1, discount: 1, total: 1 });
			expect(comments).toHaveLength(1);
			process.stdout.write(
				`${JSON.stringify({ base: `${prefix}/base`, head: `${prefix}/head`, published: published.slice(11), commit: onGithub })}\n${merged}\n`,
			);
		});
	},
);
