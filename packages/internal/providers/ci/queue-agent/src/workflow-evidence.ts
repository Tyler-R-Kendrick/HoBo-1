import type { GithubTransport } from "@hobo/ci-gh-actions";
import { z } from "zod";
import {
	type PullEvidence,
	readGithubPage,
	repositoryPath,
} from "./evidence.js";

const source = z.object({ full_name: z.string() });
const run = z.object({
	id: z.int().positive(),
	head_sha: z.string(),
	repository: source,
	head_repository: source.nullable(),
	run_attempt: z.int().positive(),
	workflow_id: z.int().positive(),
	path: z.string().regex(/^\.github\/workflows\/[a-z0-9_.-]+\.ya?ml$/i),
	conclusion: z.string().max(64).nullable(),
	status: z.string().max(64),
});
const job = z.object({
	id: z.int().positive(),
	run_id: z.int().positive(),
	run_attempt: z.int().positive(),
	head_sha: z.string(),
	status: z.string().max(64),
	conclusion: z.string().max(64).nullable(),
	created_at: z.iso.datetime(),
	started_at: z.iso.datetime().nullable(),
	completed_at: z.iso.datetime().nullable(),
});

export async function collectWorkflowEvidence(
	api: GithubTransport,
	evidence: PullEvidence,
	signal: AbortSignal,
) {
	const { repository, headSha } = evidence.review;
	const connection = { repository, installationId: evidence.installationId };
	const root = repositoryPath(connection);
	if (
		!evidence.review.complete ||
		evidence.fork ||
		evidence.state !== "open" ||
		!/^[0-9a-f]{40}$/.test(headSha)
	)
		return;
	const get = (route: string) =>
		readGithubPage(api, connection, `${root}/actions/${route}`, signal);
	const page = z
		.object({
			total_count: z.int().nonnegative(),
			workflow_runs: z.array(run).max(10),
		})
		.parse(await get(`runs?head_sha=${headSha}&per_page=10`));
	const runs = [];
	const seen = new Set<number>();
	let complete = page.total_count === page.workflow_runs.length;
	for (const entry of page.workflow_runs) {
		if (
			entry.head_sha !== headSha ||
			entry.repository.full_name !== repository ||
			entry.head_repository?.full_name !== repository ||
			seen.has(entry.id)
		)
			return;
		seen.add(entry.id);
		const results = z
			.object({
				total_count: z.int().nonnegative(),
				jobs: z.array(job).max(100),
			})
			.parse(
				await get(
					`runs/${entry.id}/attempts/${entry.run_attempt}/jobs?per_page=100`,
				),
			);
		if (results.jobs.length !== results.total_count) complete = false;
		const jobs = [];
		const ids = new Set<number>();
		for (const row of results.jobs) {
			if (
				row.head_sha !== headSha ||
				row.run_id !== entry.id ||
				row.run_attempt !== entry.run_attempt ||
				ids.has(row.id)
			)
				return;
			ids.add(row.id);
			const created = Date.parse(row.created_at);
			const skipped =
				row.status === "completed" && row.conclusion === "skipped";
			const started =
				!skipped && row.started_at ? Date.parse(row.started_at) : null;
			const ended =
				!skipped && row.completed_at ? Date.parse(row.completed_at) : null;
			if (
				(started !== null && started < created) ||
				(ended !== null && (started === null || ended < started))
			)
				return;
			jobs.push({
				id: row.id,
				status: row.status,
				conclusion: row.conclusion,
				startedMs: started,
				queueMs: started === null ? null : started - created,
				durationMs: ended === null || started === null ? null : ended - started,
				log: `https://github.com/${repository}/actions/runs/${entry.id}/job/${row.id}`,
			});
		}
		runs.push({
			runId: entry.id,
			attempt: entry.run_attempt,
			workflowId: entry.workflow_id,
			path: entry.path,
			status: entry.status,
			conclusion: entry.conclusion,
			jobs,
		});
	}
	return { repository, headSha, complete, runs };
}
