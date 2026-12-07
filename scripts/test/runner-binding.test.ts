import { execFile, execFileSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { GitHubGet } from "../../.github/actions/ci-runner-preflight/merge-group-live.mts";
import {
	bindingExitCode,
	githubHostedOnly,
	MISBOUND_EXIT_CODE,
	runnerBinding,
} from "../../.github/actions/ci-runner-preflight/runner-binding.mts";

const run = promisify(execFile);
const bash = execFileSync("bash", ["-c", "command -v bash"], {
	encoding: "utf8",
}).trim();
const wrapper = join(
	import.meta.dirname,
	"..",
	"..",
	".github/actions/ci-runner-preflight/runner-binding.sh",
);
const env = {
	RUNNER_ENVIRONMENT: "self-hosted",
	RUNNER_NAME: "hobo-local-1796598464",
	GITHUB_REPOSITORY: "Hobo-Labs/HoBo",
	GITHUB_RUN_ID: "47711199624",
	GITHUB_RUN_ATTEMPT: "1",
	GITHUB_API_URL: "https://api.github.com",
	GITHUB_TOKEN: "token",
};
const jobsPath =
	"/repos/Hobo-Labs/HoBo/actions/runs/47711199624/attempts/1/jobs?per_page=100&page=1";
type JobFixture = {
	id: number;
	name: string;
	status: string;
	runner_name: string;
	runner_group_name: string;
	labels: string[];
};
const job = (overrides: Partial<JobFixture> = {}): JobFixture => ({
	id: 146280780751,
	name: "Workspace test shard 3",
	status: "in_progress",
	runner_name: "hobo-local-1796598464",
	runner_group_name: "Default",
	labels: ["ubuntu-24.04"],
	...overrides,
});
const page = (...jobs: JobFixture[]) =>
	JSON.stringify({ total_count: jobs.length, jobs });
const answer =
	(status: number, body = ""): GitHubGet =>
	async () => ({ status, body });

describe("runner binding", () => {
	it("names GitHub-hosted image labels and nothing else", () => {
		expect(githubHostedOnly(["ubuntu-24.04"])).toBe(true);
		expect(githubHostedOnly(["ubuntu-slim", "macos-15", "windows-2025"])).toBe(
			true,
		);
		expect(githubHostedOnly(["ubuntu-24.04", "hobo"])).toBe(false);
		expect(githubHostedOnly(["hobo"])).toBe(false);
		expect(githubHostedOnly(["depot-ubuntu-24.04"])).toBe(false);
		expect(githubHostedOnly([])).toBe(false);
	});

	it("skips a GitHub-hosted machine without a lookup", async () => {
		const lookup: GitHubGet = async () => {
			throw new Error("looked up");
		};
		expect(
			await runnerBinding(
				{ ...env, RUNNER_ENVIRONMENT: "github-hosted" },
				lookup,
			),
		).toEqual({ kind: "github-hosted" });
	});

	it("stops a job that asked for a GitHub-hosted image but landed on a self-hosted runner", async () => {
		const binding = await runnerBinding(
			env,
			answer(200, page(job({ runner_name: "hobo-box-1" }), job())),
		);
		expect(binding).toEqual({
			kind: "misbound",
			runner: "hobo-local-1796598464",
			job: "Workspace test shard 3",
			labels: ["ubuntu-24.04"],
		});
		expect(bindingExitCode(binding)).toBe(MISBOUND_EXIT_CODE);
	});

	it("keeps a fleet job that asked for a self-hosted label", async () => {
		const binding = await runnerBinding(
			env,
			answer(200, page(job({ labels: ["hobo"] }))),
		);
		expect(binding).toEqual({
			kind: "bound",
			runner: "hobo-local-1796598464",
			labels: ["hobo"],
		});
		expect(bindingExitCode(binding)).toBe(0);
	});

	it("reads later pages until it finds its own job", async () => {
		const urls: string[] = [];
		const filler = Array.from({ length: 100 }, (_, index) =>
			job({ runner_name: `hobo-${index}`, labels: ["hobo"] }),
		);
		const binding = await runnerBinding(env, async (url) => {
			urls.push(url);
			return url.endsWith("page=1")
				? { status: 200, body: page(...filler) }
				: { status: 200, body: page(job()) };
		});
		expect(binding.kind).toBe("misbound");
		expect(urls).toHaveLength(2);
	});

	it("reads the public jobs page without the token when the job token may not", async () => {
		const tokens: string[] = [];
		const binding = await runnerBinding(env, async (_url, token) => {
			tokens.push(token);
			return token
				? { status: 403, body: "{}" }
				: { status: 200, body: page(job()) };
		});
		expect(binding.kind).toBe("misbound");
		expect(tokens).toEqual(["token", ""]);
	});

	it("keeps the job running when the lookup cannot decide", async () => {
		for (const lookup of [
			answer(500),
			answer(200, "not json"),
			answer(200, page(job({ runner_name: "someone-else" }))),
			answer(200, page(job({ status: "completed" }))),
			(async () => {
				throw new Error("offline");
			}) satisfies GitHubGet,
		]) {
			const binding = await runnerBinding(env, lookup);
			expect(binding.kind).toBe("unknown");
			expect(bindingExitCode(binding)).toBe(0);
		}
		expect(
			(await runnerBinding({ ...env, GITHUB_RUN_ID: "" }, answer(200))).kind,
		).toBe("unknown");
	});
});

describe("runner binding step", () => {
	let server: Server;
	let apiUrl = "";
	let reply = { status: 200, body: page(job()) };
	const seen: string[] = [];

	beforeAll(async () => {
		server = createServer((request, response) => {
			seen.push(request.url ?? "");
			response.writeHead(reply.status, { "content-type": "application/json" });
			response.end(reply.body);
		});
		await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
		const address: AddressInfo | string | null = server.address();
		if (address === null || !(address instanceof Object))
			throw new Error("the test server has no TCP port");
		apiUrl = `http://127.0.0.1:${address.port}`;
	});

	afterAll(async () => {
		await new Promise<void>((done) => server.close(() => done()));
	});

	const step = () =>
		run(bash, [wrapper], {
			env: { PATH: process.env.PATH, ...env, GITHUB_API_URL: apiUrl },
		}).then(
			(result) => ({ code: 0, stdout: result.stdout }),
			(error: { code: number; stdout: string }) => ({
				code: error.code,
				stdout: error.stdout,
			}),
		);

	it("fails a misbound job and names the runner to remove", async () => {
		reply = { status: 200, body: page(job()) };
		const result = await step();
		expect(result.code).toBe(1);
		expect(seen.at(-1)).toBe(jobsPath);
		expect(result.stdout).toContain("::error");
		expect(result.stdout).toContain("hobo-local-1796598464");
		expect(result.stdout).toContain("ubuntu-24.04");
	});

	it("warns and continues when GitHub does not answer", async () => {
		reply = { status: 502, body: "" };
		const result = await step();
		expect(result.code).toBe(0);
		expect(result.stdout).toContain("::warning");
	});
});
