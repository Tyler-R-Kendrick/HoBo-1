import type {
	DispatchedWorkflowRun,
	GithubActionsClient,
	WorkflowRun,
} from "./github-actions-client.js";
import {
	executionHostManifest,
	GITHUB_RUNNER_PROVIDER_ID,
} from "./manifest.js";
import {
	RUNNER_CATEGORY,
	type RunnerEvent,
	type RunnerJob,
	type RunnerProvider,
	type RunnerResult,
} from "./types.js";

export const RUNNER_WORKFLOW_DEFAULT = "hobo-runner.yml";
export const RUNNER_REF_DEFAULT = "main";

export interface RunTrackingOptions {
	readonly attempts?: number;
	readonly intervalMs?: number;
	readonly wait?: (ms: number) => Promise<void>;
}

export interface GithubRunnerProviderOptions {
	readonly client: GithubActionsClient;
	readonly id?: string;
	readonly workflow?: string;
	readonly ref?: string;
	readonly tracking?: RunTrackingOptions;
}

const defaultWait = (ms: number) =>
	new Promise<void>((resolve) => setTimeout(resolve, ms));

interface TrackedRun {
	readonly id: number;
	readonly conclusion: string | null;
	readonly htmlUrl: string;
}

export async function trackDispatchedRun(
	client: GithubActionsClient,
	workflow: string,
	tracking: RunTrackingOptions = {},
): Promise<TrackedRun> {
	const attempts = tracking.attempts ?? 60;
	const wait = tracking.wait ?? defaultWait;

	let run = await client.findDispatchedRun(workflow);
	for (let attempt = 0; run === undefined && attempt < attempts; attempt += 1) {
		await wait(tracking.intervalMs ?? 5000);
		run = await client.findDispatchedRun(workflow);
	}
	if (run === undefined) {
		throw new Error(
			`runner-github: no workflow_dispatch run appeared for ${workflow}`,
		);
	}
	return pollUntilCompleted(client, run, tracking);
}

export async function trackWorkflowRun(
	client: GithubActionsClient,
	dispatched: DispatchedWorkflowRun,
	tracking: RunTrackingOptions = {},
): Promise<TrackedRun> {
	return pollUntilCompleted(
		client,
		await client.getRun(dispatched.id),
		tracking,
	);
}

async function pollUntilCompleted(
	client: GithubActionsClient,
	observed: WorkflowRun,
	tracking: RunTrackingOptions,
): Promise<TrackedRun> {
	const attempts = tracking.attempts ?? 60;
	const intervalMs = tracking.intervalMs ?? 5000;
	const wait = tracking.wait ?? defaultWait;

	let run = observed;
	for (
		let attempt = 0;
		run.status !== "completed" && attempt < attempts;
		attempt += 1
	) {
		await wait(intervalMs);
		run = await client.getRun(run.id);
	}
	if (run.status !== "completed") {
		throw new Error(
			`runner-github: run ${run.id} did not complete within ${attempts} polls`,
		);
	}
	return { id: run.id, conclusion: run.conclusion, htmlUrl: run.htmlUrl };
}

export function createGithubRunnerProvider(
	options: GithubRunnerProviderOptions,
): RunnerProvider {
	const id = options.id ?? GITHUB_RUNNER_PROVIDER_ID;
	const workflow = options.workflow ?? RUNNER_WORKFLOW_DEFAULT;
	const ref = options.ref ?? RUNNER_REF_DEFAULT;

	return {
		id,
		category: RUNNER_CATEGORY,
		capabilityManifest() {
			return executionHostManifest(RUNNER_CATEGORY, { providerId: id });
		},
		async run(job: RunnerJob): Promise<RunnerResult> {
			if (job.jobId.length === 0) {
				throw new Error("runner-github: job.jobId must be a non-empty string");
			}
			const dispatched = await options.client.dispatchWorkflowRun({
				workflow: job.workflow ?? workflow,
				ref: job.ref ?? ref,
				inputs: {
					...job.inputs,
					job_id: job.jobId,
					...(job.command === undefined ? undefined : { command: job.command }),
				},
			});
			const run = await trackWorkflowRun(
				options.client,
				dispatched,
				options.tracking,
			);
			const succeeded = run.conclusion === "success";
			const events: RunnerEvent[] = [
				{
					type: "runner.JobStarted",
					jobId: job.jobId,
					providerId: id,
					runId: run.id,
					runUrl: run.htmlUrl,
				},
				{
					type: succeeded ? "runner.JobSucceeded" : "runner.JobFailed",
					jobId: job.jobId,
					providerId: id,
					runId: run.id,
					runUrl: run.htmlUrl,
				},
			];
			return {
				providerId: id,
				category: RUNNER_CATEGORY,
				jobId: job.jobId,
				status: succeeded ? "succeeded" : "failed",
				command: job.command ?? "",
				runId: run.id,
				runUrl: run.htmlUrl,
				events,
			};
		},
	};
}
