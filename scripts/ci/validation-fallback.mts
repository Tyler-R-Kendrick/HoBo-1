import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
	externalCandidates,
	githubReader,
	ledgerObserverFromEnv,
	prepaidVerdict,
	type SelfHostedPoolsInput,
	selfHostedLadder,
} from "./route-runner.mts";
import {
	asObject,
	asText,
	type JsonValue,
	parseJson,
	RUNNER_ROUTING_PATH,
	readRunnerRouting,
} from "./runner-routing.mts";

function failedLabels(page: JsonValue) {
	const jobs = asObject(page)?.jobs;
	if (!Array.isArray(jobs)) return [];
	return jobs.flatMap((entry) => {
		const job = asObject(entry);
		if (job?.conclusion !== "failure" || !Array.isArray(job.labels)) return [];
		return job.labels.flatMap((label) => asText(label)?.toLowerCase() ?? []);
	});
}

export async function directValidationRunner(
	config: string,
	page: JsonValue,
	input: Pick<
		SelfHostedPoolsInput,
		| "read"
		| "repository"
		| "ownRunId"
		| "now"
		| "publicRepository"
		| "observePrepaid"
	> & { event: string },
) {
	const routing = readRunnerRouting(config);
	if (routing?.pin !== "auto") return;
	const failed = failedLabels(page);
	const candidates = externalCandidates(config, []).filter(
		(candidate) =>
			!failed.some((label) =>
				[
					candidate.provider,
					candidate.label,
					...(candidate.sharedLabels ?? []),
				].some((prefix) => label === prefix || label.startsWith(prefix + "-")),
			),
	);
	const decision = await selfHostedLadder({
		...input,
		fleetLabel: undefined,
		candidates,
		limits: routing.queue,
		admitOnDemand: true,
		minHealth:
			input.event === "merge_group"
				? routing.mergeGroup.minPoolHealth
				: undefined,
		authorizePrepaid: async (label) => {
			const candidate = candidates.find((entry) => entry.label === label);
			if (!candidate) return false;
			const verdict = await prepaidVerdict(candidate, {
				now: input.now,
				publicRepository: input.publicRepository,
				observe: input.observePrepaid,
			});
			return (
				verdict.eligible &&
				(candidate.basis === "prepaid-wallet" ||
					(verdict.minutesRemaining ?? 0) >= 90)
			);
		},
	});
	return decision?.runner;
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	const env = process.env;
	const page = parseJson(readFileSync(process.argv[2] ?? "", "utf8"));
	if (
		!page ||
		!env.GITHUB_OUTPUT ||
		!env.GITHUB_TOKEN ||
		!env.GITHUB_REPOSITORY
	)
		throw new Error("Missing validation routing inputs");
	const runner = await directValidationRunner(
		readFileSync(RUNNER_ROUTING_PATH, "utf8"),
		page,
		{
			read: githubReader(
				env.GITHUB_API_URL ?? "https://api.github.com",
				env.GITHUB_TOKEN,
			),
			repository: env.GITHUB_REPOSITORY,
			ownRunId: Number(env.GITHUB_RUN_ID),
			now: Date.now,
			publicRepository: env.PUBLIC_REPOSITORY !== "false",
			observePrepaid: ledgerObserverFromEnv(env),
			event: env.GITHUB_EVENT_NAME ?? "",
		},
	);
	console.log("Validation fallback", runner ?? "ubuntu-latest");
	if (runner) appendFileSync(env.GITHUB_OUTPUT, "runner=" + runner + "\n");
}
