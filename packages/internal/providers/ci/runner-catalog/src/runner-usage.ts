import {
	type InsightJob,
	jobTimes as measureJobTimes,
} from "@hobo/ci-core/insights";
import {
	usageReport as report,
	type UsageOptions,
} from "@hobo/ci-core/insights/usage";
import { isGithubHostedLabel } from "./runner-order.js";

export const GITHUB_JOB_TIME_BASELINE = "ubuntu-latest";
export const GITHUB_HOSTED_RUNNER_GROUP = "GitHub Actions";

const STANDARD_HOSTED_LABEL =
	/^(?:ubuntu-(?:latest|\d+\.\d+)(?:-arm)?|ubuntu-slim|windows-(?:latest|\d{4})|windows-11-arm|macos-(?:latest|\d+)(?:-intel)?)$/u;
const MACOS_LARGER_LABEL = /^macos-(?:latest|\d+)(?:-intel)?-x?large$/u;

type RunnerOf = Pick<InsightJob, "labels" | "runnerGroup">;

const lower = (label: string): string => label.trim().toLowerCase();

export function isLargerRunnerJob(job: RunnerOf): boolean {
	const labels = job.labels.map(lower);
	return (
		labels.some((label) => MACOS_LARGER_LABEL.test(label)) ||
		(job.runnerGroup === GITHUB_HOSTED_RUNNER_GROUP &&
			labels.some((label) => !STANDARD_HOSTED_LABEL.test(label)))
	);
}

function onGithubRunner(job: RunnerOf): boolean {
	return (
		job.runnerGroup === GITHUB_HOSTED_RUNNER_GROUP ||
		job.labels.some((label) => MACOS_LARGER_LABEL.test(lower(label))) ||
		(job.labels.length > 0 && job.labels.every(isGithubHostedLabel))
	);
}

export function githubBillsJob(
	job: RunnerOf,
	repositoryPrivate: boolean,
): boolean {
	return onGithubRunner(job) && (repositoryPrivate || isLargerRunnerJob(job));
}

function billedJob(job: InsightJob): boolean {
	return job.billed || isLargerRunnerJob(job);
}

function hostedJob(job: InsightJob): boolean {
	return job.billed || onGithubRunner(job) || isLargerRunnerJob(job);
}

export function usageReport(
	runs: Parameters<typeof report>[0],
	options: Omit<UsageOptions, "rate" | "billed" | "hosted"> & {
		githubRate: UsageOptions["rate"];
	},
) {
	return report(runs, {
		...options,
		rate: options.githubRate,
		billed: billedJob,
		hosted: hostedJob,
	});
}

export function jobTimes(runs: Parameters<typeof measureJobTimes>[0]) {
	return measureJobTimes(runs, { baselineKey: GITHUB_JOB_TIME_BASELINE });
}
