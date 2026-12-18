import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	fetchGitHub,
	type GitHubGet,
	list,
	member,
	parseBody,
	text,
} from "./merge-group-live.mts";

export type RunnerBinding =
	| { readonly kind: "github-hosted" }
	| {
			readonly kind: "bound";
			readonly runner: string;
			readonly labels: readonly string[];
	  }
	| {
			readonly kind: "misbound";
			readonly runner: string;
			readonly job: string;
			readonly labels: readonly string[];
	  }
	| { readonly kind: "unknown"; readonly reason: string };

export type RunnerBindingEnv = {
	readonly RUNNER_ENVIRONMENT?: string;
	readonly RUNNER_NAME?: string;
	readonly GITHUB_REPOSITORY?: string;
	readonly GITHUB_RUN_ID?: string;
	readonly GITHUB_RUN_ATTEMPT?: string;
	readonly GITHUB_API_URL?: string;
	readonly GITHUB_TOKEN?: string;
};

export const MISBOUND_EXIT_CODE = 3;

const GITHUB_HOSTED_IMAGE = /^(?:ubuntu|windows|macos)-[\w.-]+$/iu;
const JOBS_PER_PAGE = 100;
const MAX_JOB_PAGES = 5;

export function githubHostedOnly(labels: readonly string[]): boolean {
	return (
		labels.length > 0 &&
		labels.every((label) => GITHUB_HOSTED_IMAGE.test(label))
	);
}

type JobRow = {
	readonly name: string;
	readonly status: string;
	readonly runner: string;
	readonly labels: readonly string[];
};

function jobRows(body: string): readonly JobRow[] | undefined {
	const jobs = member(parseBody(body), "jobs");
	if (!Array.isArray(jobs)) return undefined;
	return list(jobs).map((job) => ({
		name: text(member(job, "name")) ?? "",
		status: text(member(job, "status")) ?? "",
		runner: text(member(job, "runner_name")) ?? "",
		labels: list(member(job, "labels")).flatMap((label) => text(label) ?? []),
	}));
}

async function readPage(
	get: GitHubGet,
	url: string,
	token: string,
): Promise<{ readonly rows: readonly JobRow[] } | { readonly reason: string }> {
	let response = await get(url, token);
	if (token && [401, 403, 404].includes(response.status))
		response = await get(url, "");
	if (response.status !== 200)
		return { reason: `the jobs page answered HTTP ${response.status}` };
	const rows = jobRows(response.body);
	return rows ? { rows } : { reason: "the jobs page carried no jobs list" };
}

export async function runnerBinding(
	env: RunnerBindingEnv,
	get: GitHubGet,
): Promise<RunnerBinding> {
	if (env.RUNNER_ENVIRONMENT !== "self-hosted")
		return { kind: "github-hosted" };
	const runner = env.RUNNER_NAME ?? "";
	const repository = env.GITHUB_REPOSITORY ?? "";
	const runId = env.GITHUB_RUN_ID ?? "";
	const attempt = env.GITHUB_RUN_ATTEMPT || "1";
	if (
		!runner ||
		!/^[\w.-]+\/[\w.-]+$/u.test(repository) ||
		!/^\d+$/u.test(runId)
	)
		return {
			kind: "unknown",
			reason: "the runner name, repository or run id is unset",
		};
	const api = (env.GITHUB_API_URL ?? "https://api.github.com").replace(
		/\/+$/u,
		"",
	);
	for (let pageNumber = 1; pageNumber <= MAX_JOB_PAGES; pageNumber += 1) {
		let read: Awaited<ReturnType<typeof readPage>>;
		try {
			read = await readPage(
				get,
				`${api}/repos/${repository}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=${JOBS_PER_PAGE}&page=${pageNumber}`,
				env.GITHUB_TOKEN ?? "",
			);
		} catch (error) {
			return {
				kind: "unknown",
				reason: error instanceof Error ? error.message : String(error),
			};
		}
		if ("reason" in read) return { kind: "unknown", reason: read.reason };
		const { rows } = read;
		const own = rows.find(
			(row) => row.runner === runner && row.status === "in_progress",
		);
		if (own !== undefined)
			return githubHostedOnly(own.labels)
				? { kind: "misbound", runner, job: own.name, labels: own.labels }
				: { kind: "bound", runner, labels: own.labels };
		if (rows.length < JOBS_PER_PAGE) break;
	}
	return {
		kind: "unknown",
		reason: `no in-progress job of this run names runner ${runner}`,
	};
}

export function bindingExitCode(
	binding: RunnerBinding,
): 0 | typeof MISBOUND_EXIT_CODE {
	return binding.kind === "misbound" ? MISBOUND_EXIT_CODE : 0;
}

export function bindingMessage(binding: RunnerBinding): string | undefined {
	switch (binding.kind) {
		case "github-hosted":
		case "bound":
			return undefined;
		case "misbound":
			return `::error title=Self-hosted runner took a GitHub-hosted job::Job "${binding.job}" asked only for ${binding.labels.join(", ")}, a GitHub-hosted image, but the self-hosted runner ${binding.runner} took it. A self-hosted runner that advertises a GitHub-hosted label steals hosted jobs and runs them on the wrong machine; remove it under Settings > Actions > Runners. The job stops before using it, and reroute-stranded re-runs the run.`;
		case "unknown":
			return `::warning::Could not confirm this self-hosted runner was asked for (${binding.reason}); the job continues`;
	}
}

async function runCli(): Promise<void> {
	const binding = await runnerBinding(process.env, fetchGitHub);
	const message = bindingMessage(binding);
	if (message) console.log(message);
	process.exitCode = bindingExitCode(binding);
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : undefined;
if (invokedPath === fileURLToPath(import.meta.url)) {
	await runCli();
}
