import type {
	GithubActionsClient,
	RunnerEvent,
	RunnerJob,
	RunnerProvider,
	RunnerResult,
	RunTrackingOptions,
} from "@hobo/runners-github";
import { RUNNER_CATEGORY, trackWorkflowRun } from "@hobo/runners-github";

import {
	BLACKSMITH_PROVIDER_ID,
	BLACKSMITH_RUNS_ON_DEFAULT,
	executionHostManifest,
} from "./manifest.js";

export const BLACKSMITH_RUNNER_WORKFLOW_DEFAULT = "hobo-runner-blacksmith.yml";

export interface BlacksmithRunnerProviderOptions {
	readonly client: GithubActionsClient;
	readonly id?: string;
	readonly workflow?: string;
	readonly ref?: string;
	readonly runsOn?: string;
	readonly tracking?: RunTrackingOptions;
}

export function createBlacksmithRunnerProvider(
	options: BlacksmithRunnerProviderOptions,
): RunnerProvider {
	const id = options.id ?? BLACKSMITH_PROVIDER_ID;
	const workflow = options.workflow ?? BLACKSMITH_RUNNER_WORKFLOW_DEFAULT;
	const ref = options.ref ?? "main";
	const runsOn = options.runsOn ?? BLACKSMITH_RUNS_ON_DEFAULT;

	return {
		id,
		category: RUNNER_CATEGORY,
		capabilityManifest() {
			return executionHostManifest(RUNNER_CATEGORY, { providerId: id });
		},
		async run(job: RunnerJob): Promise<RunnerResult> {
			if (job.jobId.length === 0) {
				throw new Error(
					"runner-blacksmith: job.jobId must be a non-empty string",
				);
			}
			const dispatched = await options.client.dispatchWorkflowRun({
				workflow: job.workflow ?? workflow,
				ref: job.ref ?? ref,
				inputs: {
					...job.inputs,
					job_id: job.jobId,
					runs_on: runsOn,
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
