import { parseArgs } from "node:util";
import type { InsightRun } from "@hobo/ci-core/insights";
import type { MinuteRate } from "@hobo/ci-core/insights/usage";
import {
	foldInsightWebhook,
	GITHUB_INCLUDED_COMPUTE_OBSERVED_AT,
	GITHUB_INCLUDED_COMPUTE_SOURCE,
	GITHUB_LINUX_USD_PER_MINUTE,
	GithubMinutesReader,
	parseInsightWebhook,
} from "@hobo/ci-gh-actions";
import { usageReport } from "@hobo/ci-gh-actions/runner-usage";
import type { CommandResult } from "@hobo/commands";
import { z } from "zod";
import {
	CiCommandStop,
	ciUsage,
	noRelaySelected,
	parseSince,
	type RelayReadTarget,
	readRelayApi,
	relayReplyInvalid,
	selectRelay,
	stopping,
} from "./ci-activity.js";
import type { CiCommand, CiCommandContext } from "./ci-commands.js";
import {
	GITHUB_APP_NEEDED_REFUSAL,
	GITHUB_REST_ORIGIN,
	GithubApiError,
	GithubAppNeeded,
	type GithubAppReader,
	githubAppReader,
} from "./ci-github-app.js";

const DAY_MS = 86_400_000;

// public-contract: how far back `hobo ci usage` and `performance` read when --since is not given.
export const INSIGHT_DEFAULT_WINDOW_MS = 30 * DAY_MS;
// public-contract: runs `--source github` reads when --runs is not given.
export const GITHUB_HISTORY_DEFAULT_RUNS = 50;
// public-contract: the most runs `--source github` reads.
export const GITHUB_HISTORY_MAX_RUNS = 100;

export const GITHUB_STANDARD_RATE: MinuteRate = {
	usdPerMinute: GITHUB_LINUX_USD_PER_MINUTE,
	source: GITHUB_INCLUDED_COMPUTE_SOURCE,
	readOn: GITHUB_INCLUDED_COMPUTE_OBSERVED_AT,
};

const USAGE_HELP = [
	"hobo ci usage [--repo owner/name] [--since 30d] [--json]",
	"hobo ci usage --source github [--repo owner/name] [--since 30d] [--runs <n>] [--json]",
	"Billed minutes per runner and day, short jobs, minutes kept off GitHub-hosted runners and the included minutes left.",
	"  --source relay   the connected relay's run history (default; --relay, .hobo/ci.json, HOBO_CI_RELAY_URL or the hobo ci setup link)",
	"  --source github  the repository's recent runs, read through HoBo's GitHub App installation on it",
].join("\n");

const time = z.string().min(1).nullish();

const GithubRepository = z.looseObject({
	full_name: z.string().min(1),
	private: z.boolean(),
	default_branch: z.string().nullish(),
});

const GithubRun = z.looseObject({
	id: z.number().int().positive(),
	run_attempt: z.number().int().positive().nullish(),
	status: z.string().nullish(),
	created_at: z.string().min(1),
	run_started_at: time,
});

const GithubJob = z.looseObject({
	conclusion: z.string().nullish(),
	completed_at: time,
});

const RunsPage = z.looseObject({ workflow_runs: z.array(GithubRun) });
const JobsPage = z.looseObject({
	total_count: z.number().int().nonnegative().optional(),
	jobs: z.array(GithubJob),
});
const JOBS_PER_PAGE = 100;
const MAX_JOB_PAGES = 10;
const MAX_RUN_ATTEMPTS = 50;

export type GithubHistory = Readonly<{
	repository: string;
	private: boolean;
	runs: readonly InsightRun[];
	listed: number;
}>;

function earlierAttempt(
	run: z.infer<typeof GithubRun>,
	attempt: number,
	jobs: readonly z.infer<typeof GithubJob>[],
) {
	const failed = jobs.some(
		(job) => job.conclusion === "failure" || job.conclusion === "timed_out",
	);
	const ends = jobs.flatMap((job) =>
		job.completed_at ? [Date.parse(job.completed_at)] : [],
	);
	const end = ends.length > 0 ? Math.max(...ends) : undefined;
	return {
		...run,
		run_attempt: attempt,
		run_started_at: null,
		conclusion: failed ? "failure" : null,
		status: end === undefined ? "in_progress" : "completed",
		updated_at: end === undefined ? null : new Date(end).toISOString(),
	};
}

async function attemptJobs(
	api: (path: string) => Promise<string>,
	path: string,
): Promise<z.infer<typeof GithubJob>[]> {
	const jobs: z.infer<typeof GithubJob>[] = [];
	for (let page = 1; page <= MAX_JOB_PAGES; page++) {
		const response = JobsPage.parse(
			JSON.parse(await api(page === 1 ? path : `${path}&page=${page}`)),
		);
		jobs.push(...response.jobs);
		const total = response.total_count;
		if (total !== undefined && jobs.length > total)
			throw new Error("GitHub returned an inconsistent job count");
		if (
			(total !== undefined && jobs.length === total) ||
			response.jobs.length < JOBS_PER_PAGE
		) {
			if (total !== undefined && jobs.length < total)
				throw new Error("GitHub returned an incomplete job list");
			return jobs;
		}
	}
	throw new Error(
		`A run attempt has more than ${JOBS_PER_PAGE * MAX_JOB_PAGES} jobs.`,
	);
}

export async function readGithubHistory(
	input: Readonly<{
		repository: string;
		runs: number;
		sinceMs: number;
		github: GithubAppReader;
	}>,
): Promise<GithubHistory> {
	const api = (path: string): Promise<string> => input.github.read(path);
	const repo = `repos/${input.repository}`;
	const repository = GithubRepository.parse(JSON.parse(await api(repo)));
	const listed = RunsPage.parse(
		JSON.parse(await api(`${repo}/actions/runs?per_page=${input.runs}`)),
	).workflow_runs.filter((run) => run.status === "completed");
	const runs: InsightRun[] = [];
	for (const run of listed) {
		const created = Date.parse(run.run_started_at ?? run.created_at);
		if (Number.isNaN(created) || created < input.sinceMs) continue;
		const latest = run.run_attempt ?? 1;
		if (latest > MAX_RUN_ATTEMPTS)
			throw new Error(
				`A run has more than ${MAX_RUN_ATTEMPTS} attempts to read.`,
			);
		for (let attempt = latest; attempt >= 1; attempt--) {
			const jobs = await attemptJobs(
				api,
				`${repo}/actions/runs/${run.id}/attempts/${attempt}/jobs?per_page=${JOBS_PER_PAGE}`,
			);
			const described =
				attempt === latest ? run : earlierAttempt(run, attempt, jobs);
			const runFact = parseInsightWebhook(
				"workflow_run",
				JSON.stringify({
					action: "completed",
					workflow_run: described,
					repository,
				}),
			);
			if (runFact === undefined) continue;
			let folded = foldInsightWebhook(undefined, runFact);
			for (const job of jobs) {
				const jobFact = parseInsightWebhook(
					"workflow_job",
					JSON.stringify({
						action: "completed",
						workflow_job: job,
						repository,
					}),
				);
				if (jobFact !== undefined) folded = foldInsightWebhook(folded, jobFact);
			}
			runs.push(folded);
		}
	}
	return {
		repository: repository.full_name,
		private: repository.private,
		runs,
		listed: listed.length,
	};
}

export function githubFailure(error: Error): CommandResult {
	if (error instanceof GithubAppNeeded) return GITHUB_APP_NEEDED_REFUSAL;
	if (error instanceof GithubApiError && error.kind === "timeout")
		return {
			ok: false,
			status: "unconfirmed",
			code: "HOBO_CI_OPERATION_TIMEOUT",
			message: "The GitHub request timed out. Nothing was changed; retry.",
		};
	const status = error instanceof GithubApiError ? error.httpStatus : undefined;
	return {
		ok: false,
		status: "error",
		code: "HOBO_CI_GITHUB_FAILED",
		message:
			status === 401 || status === 403
				? "GitHub denied this read. Check that HoBo's GitHub App is installed on the repository with Actions read permission."
				: status === 404
					? "GitHub found no such repository. Check --repo."
					: "GitHub could not be read, or answered with something that is not a run. Check that HoBo's GitHub App is installed on the repository with Actions read permission.",
	};
}

export async function githubRepository(
	context: CiCommandContext,
	repo: string | undefined,
	help: string,
): Promise<Readonly<{ root: string; repository: string }>> {
	let local: Awaited<ReturnType<CiCommandContext["localRepository"]>>;
	try {
		local = await context.localRepository(repo);
	} catch {
		throw ciUsage(
			"Run this in a GitHub checkout or pass --repo owner/name.",
			help,
		);
	}
	if (!local.repository)
		throw ciUsage(
			"Run this in a GitHub checkout or pass --repo owner/name.",
			help,
		);
	return { root: local.root, repository: local.repository };
}

export async function githubHistoryOrStop(
	read: () => Promise<GithubHistory>,
): Promise<GithubHistory> {
	try {
		return await read();
	} catch (error) {
		throw new CiCommandStop(
			githubFailure(
				error instanceof Error ? error : new Error("GitHub read failed"),
			),
		);
	}
}

const count = z.number().int().min(0);
const totals = {
	jobs: count,
	billedMinutes: z.number(),
	shortJobs: count,
	wasteMinutes: z.number(),
	keptMinutes: z.number(),
	keptUsd: z.number(),
	relayJobsAnswered: count,
	relaySavedMinutes: z.number(),
	relaySavedUsd: z.number(),
};

export const relaySinceMs = z.number().int().min(0).max(8_640_000_000_000_000);

export const UsageReportJson = z.object({
	sinceMs: relaySinceMs,
	runs: count,
	...totals,
	rate: z.object({
		usdPerMinute: z.number(),
		source: z.string(),
		readOn: z.string(),
	}),
	runners: z.array(
		z.object({ runner: z.string(), hosted: z.boolean(), ...totals }),
	),
	days: z.array(z.object({ day: z.string(), ...totals })),
	included: z
		.object({
			usedMinutes: z.number(),
			includedMinutes: z.number(),
			remainingMinutes: z.number(),
			burnPerDay: z.number(),
			daysLeft: z.number().optional(),
		})
		.optional(),
});
export type UsageReportView = z.infer<typeof UsageReportJson>;

export const minutesText = (value: number): string =>
	value >= 10 ? `${Math.round(value)} min` : `${value.toFixed(1)} min`;

const usd = (value: number): string => `$${value.toFixed(2)}`;

export function dayOf(ms: number): string {
	return new Date(ms).toISOString().slice(0, 10);
}

export function usageLines(
	report: UsageReportView,
	heading: string,
): readonly string[] {
	const lines = [
		heading,
		`  billed     ${minutesText(report.billedMinutes)} on GitHub-hosted runners in ${report.jobs} finished jobs`,
		`  short      ${report.shortJobs} billed jobs under a minute, ${minutesText(report.wasteMinutes)} billed but not run`,
		`  kept off   ${minutesText(report.keptMinutes)} ran on other runners, ${usd(report.keptUsd)} at ${usd(report.rate.usdPerMinute)}/min (${report.rate.source}, read ${report.rate.readOn})`,
		`  checks     ${report.relayJobsAnswered} relay jobs answered without a billed minute, saving ${minutesText(report.relaySavedMinutes)} (${usd(report.relaySavedUsd)})`,
		report.included === undefined
			? "  included   not measured: the plan's included minutes could not be read"
			: `  included   ${minutesText(report.included.usedMinutes)} of ${minutesText(report.included.includedMinutes)} used, ${minutesText(report.included.remainingMinutes)} left, burning ${minutesText(report.included.burnPerDay)} a day${report.included.daysLeft === undefined ? "" : `, ${Math.floor(report.included.daysLeft)} days left`}`,
	];
	if (report.runners.length > 0)
		lines.push(
			"runners",
			...report.runners
				.slice(0, 12)
				.map(
					(row) =>
						`  ${row.runner}  ${row.hosted ? "GitHub-hosted" : "elsewhere"}  billed ${minutesText(row.billedMinutes)}  kept ${minutesText(row.keptMinutes)}  short ${row.shortJobs}  jobs ${row.jobs}`,
				),
		);
	if (report.days.length > 0)
		lines.push(
			"days",
			...report.days
				.slice(-14)
				.map(
					(day) =>
						`  ${day.day}  billed ${minutesText(day.billedMinutes)}  kept ${minutesText(day.keptMinutes)}  short ${day.shortJobs}`,
				),
		);
	return lines;
}

export async function readRelayReport<T>(
	context: CiCommandContext,
	target: RelayReadTarget,
	path: string,
	query: Readonly<{ repository: string | undefined; sinceMs: number }>,
	schema: z.ZodType<T>,
	command: "hobo ci usage" | "hobo ci performance",
): Promise<T> {
	const params = new URLSearchParams();
	if (query.repository) params.set("repository", query.repository);
	params.set("since", String(Math.max(0, Math.floor(query.sinceMs))));
	const body = await readRelayApi(context, target, path, params, () => ({
		ok: false,
		status: "unavailable",
		code: "HOBO_CI_NOT_STORED_HERE",
		message:
			"This relay keeps no run history (the hosted relay stores none). Read GitHub instead with --source github.",
		remediation: [
			command === "hobo ci usage"
				? "Run hobo ci usage --source github."
				: "Run hobo ci performance --source github.",
		],
	}));
	try {
		return schema.parse(JSON.parse(body));
	} catch {
		throw relayReplyInvalid(target.origin);
	}
}

export type InsightArgs = Readonly<{
	source: "relay" | "github";
	relay: string | undefined;
	tokenFile: string | undefined;
	repo: string | undefined;
	sinceMs: number;
	runs: number;
}>;

export function parseInsightArgs(
	args: readonly string[],
	nowMs: number,
	help: string,
): InsightArgs {
	let values: Readonly<{
		source?: string | undefined;
		relay?: string | undefined;
		"token-file"?: string | undefined;
		repo?: string | undefined;
		since?: string | undefined;
		runs?: string | undefined;
	}>;
	try {
		values = parseArgs({
			args: [...args],
			allowPositionals: false,
			strict: true,
			options: {
				source: { type: "string" },
				relay: { type: "string" },
				"token-file": { type: "string" },
				repo: { type: "string" },
				since: { type: "string" },
				runs: { type: "string" },
				json: { type: "boolean" },
			},
		}).values;
	} catch (error) {
		throw ciUsage(
			error instanceof Error ? error.message : "Invalid arguments.",
			help,
		);
	}
	const source = values.source ?? "relay";
	if (source !== "relay" && source !== "github")
		throw ciUsage("--source is relay or github.", help);
	const sinceMs =
		values.since === undefined
			? nowMs - INSIGHT_DEFAULT_WINDOW_MS
			: parseSince(values.since, nowMs);
	if (sinceMs === undefined)
		throw ciUsage("--since takes 30d, 12h, 30m or a date.", help);
	const runs =
		values.runs === undefined
			? GITHUB_HISTORY_DEFAULT_RUNS
			: Number(values.runs);
	if (!Number.isSafeInteger(runs) || runs < 1 || runs > GITHUB_HISTORY_MAX_RUNS)
		throw ciUsage(
			`--runs is a whole number from 1 to ${GITHUB_HISTORY_MAX_RUNS}.`,
			help,
		);
	if (values.runs !== undefined && source !== "github")
		throw ciUsage("--runs goes with --source github.", help);
	return {
		source,
		relay: values.relay,
		tokenFile: values["token-file"],
		repo: values.repo,
		sinceMs,
		runs,
	};
}

export function contextGithubApp(
	context: CiCommandContext,
	repository: string,
	scope: string,
): GithubAppReader {
	return githubAppReader({
		credentials: context.credentials,
		repository,
		fetch: context.fetch,
		scope,
	});
}

async function usageFromGithub(
	context: CiCommandContext,
	options: InsightArgs,
): Promise<CommandResult> {
	const { repository } = await githubRepository(
		context,
		options.repo,
		USAGE_HELP,
	);
	const github = contextGithubApp(context, repository, "hobo ci usage");
	const history = await githubHistoryOrStop(() =>
		readGithubHistory({
			repository,
			runs: options.runs,
			sinceMs: options.sinceMs,
			github,
		}),
	);
	const owner = history.repository.split("/")[0] ?? "";
	const reader = new GithubMinutesReader({
		fetch: context.fetch,
		baseUrl: GITHUB_REST_ORIGIN,
		token: () => github.token().catch(() => undefined),
		plan: undefined,
		recentMinutes: undefined,
		now: context.now,
		cacheMs: 0,
	});
	const computed = usageReport(history.runs, {
		githubRate: GITHUB_STANDARD_RATE,
		included: await reader.usage(owner),
		publicRepositories: new Set(history.private ? [] : [history.repository]),
	});
	const report = UsageReportJson.parse(
		JSON.parse(
			JSON.stringify({
				sinceMs: options.sinceMs,
				runs: history.runs.length,
				...computed,
			}),
		),
	);
	return {
		message: usageLines(
			report,
			`Actions usage for ${history.repository} since ${dayOf(options.sinceMs)}, from GitHub (${history.runs.length} run attempts of the newest ${history.listed} runs):`,
		).join("\n"),
		data: { source: "github", repository: history.repository, report },
	};
}

async function usage(context: CiCommandContext): Promise<CommandResult> {
	const options = parseInsightArgs(context.args, context.now(), USAGE_HELP);
	if (options.source === "github") return usageFromGithub(context, options);
	const target = await selectRelay(context, options);
	if (!target) return noRelaySelected(", or pass --source github");
	const report = await readRelayReport(
		context,
		target,
		"/usage",
		{ repository: options.repo, sinceMs: options.sinceMs },
		UsageReportJson,
		"hobo ci usage",
	);
	return {
		message: usageLines(
			report,
			`Actions usage for ${options.repo ?? "every connected repository"} since ${dayOf(report.sinceMs)}, from the relay (${report.runs} run attempts):`,
		).join("\n"),
		data: {
			source: "relay",
			relay: target.origin,
			repository: options.repo ?? null,
			report,
		},
	};
}

export const CI_USAGE_COMMAND: CiCommand = {
	name: "usage",
	summary:
		"Billed minutes per runner and day, short jobs, minutes kept off GitHub-hosted runners and the included minutes left.",
	run: (context) => stopping(() => usage(context)),
};
