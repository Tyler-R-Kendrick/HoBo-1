import { appendFileSync } from "node:fs";
import process from "node:process";
import { pathToFileURL } from "node:url";

export type PhaseWorkflowRun = Readonly<{
	id?: number | undefined;
	event?: string | undefined;
	status?: string | null | undefined;
	conclusion?: string | null | undefined;
	path?: string | undefined;
	head_sha?: string | undefined;
	head_tree_id?: string | undefined;
	repository?: Readonly<{ full_name?: string | undefined }> | null | undefined;
	head_repository?:
		| Readonly<{ full_name?: string | undefined }>
		| null
		| undefined;
}>;

export type PhaseRunJob = Readonly<{
	name?: string | undefined;
	status?: string | null | undefined;
	conclusion?: string | null | undefined;
}>;

export type PhaseRunArtifact = Readonly<{
	name?: string | undefined;
	expired?: boolean | undefined;
}>;

export type PhaseReuseInput = Readonly<{
	eventName: string;
	workflowBasename: string;
	repository: string;
	currentRunId?: number | undefined;
	targetSha: string;
	targetTree: string;
	requiredGateJobs: readonly string[];
	runs: readonly PhaseWorkflowRun[];
	resolveCommitTree: (sha: string) => Promise<string | undefined>;
	readJobs: (runId: number) => Promise<readonly PhaseRunJob[] | undefined>;
	readArtifacts?:
		| ((runId: number) => Promise<readonly PhaseRunArtifact[] | undefined>)
		| undefined;
}>;

export type PhaseReuseDecision = Readonly<{
	reuse: boolean;
	reason: string;
	runId?: number;
}>;

const SHA = /^[0-9a-f]{40}$/u;

export function defaultRequiredGateJobs(
	workflowBasename: string,
): readonly string[] {
	switch (workflowBasename) {
		case "hobo-ci.yml":
			return ["PR impact gate", "Main full gate (finish)"];
		case "release-hobo.yml":
			return ["HoBo release PR gate (required)"];
		case "release-hobo-pr.yml":
			return ["HoBo release integration PR gate"];
		default:
			return [];
	}
}

function eligibleSourceEvents(eventName: string): ReadonlySet<string> {
	if (eventName === "pull_request") {
		return new Set(["pull_request", "workflow_dispatch"]);
	}
	if (eventName === "merge_group") {
		return new Set(["pull_request"]);
	}
	if (eventName === "push") {
		return new Set(["merge_group"]);
	}
	return new Set();
}

function sameRepository(run: PhaseWorkflowRun, repository: string): boolean {
	const expected = repository.trim().toLowerCase();
	if (!expected) return false;
	const own = run.repository?.full_name?.trim().toLowerCase();
	if (own !== expected) return false;
	const head = run.head_repository?.full_name?.trim().toLowerCase();
	return head === undefined || head === expected;
}

function gateJobPassed(
	jobs: readonly PhaseRunJob[] | undefined,
	requiredJobs: ReadonlySet<string>,
): boolean {
	if (!jobs || requiredJobs.size === 0) return false;
	return jobs.some(
		(job) =>
			job.name !== undefined &&
			requiredJobs.has(job.name.trim()) &&
			job.status === "completed" &&
			job.conclusion === "success",
	);
}

export async function decidePhaseReuse(
	input: PhaseReuseInput,
): Promise<PhaseReuseDecision> {
	const allowedEvents = eligibleSourceEvents(input.eventName);
	if (allowedEvents.size === 0) {
		return {
			reuse: false,
			reason: `event ${input.eventName} does not reuse prior phases`,
		};
	}
	const requiredSet = new Set(input.requiredGateJobs);
	if (requiredSet.size === 0) {
		return {
			reuse: false,
			reason: `no required gate job configured for ${input.workflowBasename}`,
		};
	}
	const normalizedTree = input.targetTree.trim().toLowerCase();
	if (!SHA.test(normalizedTree)) {
		return {
			reuse: false,
			reason: "target tree SHA is unavailable",
		};
	}
	const artifactPattern = new RegExp(
		`^pr-fabric-tested-[0-9a-f]{40}-${normalizedTree}$`,
		"u",
	);
	const workflowPath = `.github/workflows/${input.workflowBasename}`;
	const candidates = input.runs
		.filter(
			(run) =>
				run.id !== undefined &&
				run.id !== input.currentRunId &&
				run.status === "completed" &&
				run.conclusion === "success" &&
				run.path === workflowPath &&
				run.event !== undefined &&
				allowedEvents.has(run.event) &&
				sameRepository(run, input.repository),
		)
		.sort((left, right) => (right.id ?? 0) - (left.id ?? 0));

	for (const run of candidates) {
		const runId = run.id;
		if (runId === undefined) continue;
		let treeMatched = run.head_tree_id?.trim().toLowerCase() === normalizedTree;
		if (!treeMatched && input.readArtifacts) {
			const artifacts = await input.readArtifacts(runId);
			treeMatched =
				artifacts?.some(
					(artifact) =>
						artifact.expired !== true &&
						artifactPattern.test((artifact.name ?? "").trim().toLowerCase()),
				) === true;
		}
		if (!treeMatched) {
			const headSha = run.head_sha?.trim().toLowerCase() ?? "";
			if (!SHA.test(headSha)) continue;
			const resolvedTree = (await input.resolveCommitTree(headSha))
				?.trim()
				.toLowerCase();
			treeMatched = resolvedTree === normalizedTree;
		}
		if (!treeMatched) continue;
		const jobs = await input.readJobs(runId);
		if (!gateJobPassed(jobs, requiredSet)) continue;
		return {
			reuse: true,
			reason: `reused green ${run.event} run ${runId} on matching tree ${normalizedTree}`,
			runId,
		};
	}
	return {
		reuse: false,
		reason: `no green prior phase run matches tree ${normalizedTree}`,
	};
}

function workflowBasenameFromEnv(env: NodeJS.ProcessEnv): string {
	const ref = env.GITHUB_WORKFLOW_REF ?? "";
	const match = /\/\.github\/workflows\/([^@/]+\.ya?ml)(?:@|$)/u.exec(ref);
	return match?.[1] ?? "hobo-ci.yml";
}

type JsonValue =
	| null
	| boolean
	| number
	| string
	| readonly JsonValue[]
	| JsonObject;
interface JsonObject {
	readonly [key: string]: JsonValue;
}

const tagOf = Object.prototype.toString;

function asObject(value: JsonValue | undefined): JsonObject | undefined {
	return tagOf.call(value) === "[object Object]"
		? (value as JsonObject)
		: undefined;
}

function asText(value: JsonValue | undefined): string | undefined {
	return tagOf.call(value) === "[object String]"
		? (value as string)
		: undefined;
}

function asNumber(value: JsonValue | undefined): number | undefined {
	return tagOf.call(value) === "[object Number]"
		? (value as number)
		: undefined;
}

function asBoolean(value: JsonValue | undefined): boolean | undefined {
	return tagOf.call(value) === "[object Boolean]"
		? (value as boolean)
		: undefined;
}

function asList(
	value: JsonValue | undefined,
): readonly JsonValue[] | undefined {
	return Array.isArray(value) ? value : undefined;
}

function parseJson(text: string): JsonValue | undefined {
	try {
		return JSON.parse(text) as JsonValue;
	} catch {
		return undefined;
	}
}

function decodeRepoRef(
	value: JsonValue | undefined,
): Readonly<{ full_name?: string | undefined }> | null | undefined {
	if (value === null) return null;
	const obj = asObject(value);
	if (!obj) return undefined;
	return { full_name: asText(obj.full_name) };
}

function decodeWorkflowRunsResponse(
	root: JsonValue,
): readonly PhaseWorkflowRun[] {
	const obj = asObject(root);
	const rows = obj ? asList(obj.workflow_runs) : undefined;
	if (!rows) return [];
	const runs: PhaseWorkflowRun[] = [];
	for (const entry of rows) {
		const row = asObject(entry);
		if (!row) continue;
		const headCommit = asObject(row.head_commit);
		runs.push({
			id: asNumber(row.id),
			event: asText(row.event),
			status: row.status === null ? null : asText(row.status),
			conclusion: row.conclusion === null ? null : asText(row.conclusion),
			path: asText(row.path),
			head_sha: asText(row.head_sha),
			head_tree_id: headCommit ? asText(headCommit.tree_id) : undefined,
			repository: decodeRepoRef(row.repository),
			head_repository: decodeRepoRef(row.head_repository),
		});
	}
	return runs;
}

function decodeCommitTree(root: JsonValue): string | undefined {
	const obj = asObject(root);
	const tree = obj ? asObject(obj.tree) : undefined;
	return tree ? asText(tree.sha) : undefined;
}

function decodeRunJobsResponse(root: JsonValue): PhaseRunJob[] | undefined {
	const obj = asObject(root);
	const rows = obj ? asList(obj.jobs) : undefined;
	if (!rows) return undefined;
	const jobs: PhaseRunJob[] = [];
	for (const entry of rows) {
		const row = asObject(entry);
		if (!row) continue;
		jobs.push({
			name: asText(row.name),
			status: row.status === null ? null : asText(row.status),
			conclusion: row.conclusion === null ? null : asText(row.conclusion),
		});
	}
	return jobs;
}

function decodeRunArtifactsResponse(
	root: JsonValue,
): PhaseRunArtifact[] | undefined {
	const obj = asObject(root);
	const rows = obj ? asList(obj.artifacts) : undefined;
	if (!rows) return undefined;
	const artifacts: PhaseRunArtifact[] = [];
	for (const entry of rows) {
		const row = asObject(entry);
		if (!row) continue;
		artifacts.push({
			name: asText(row.name),
			expired: asBoolean(row.expired),
		});
	}
	return artifacts;
}

async function fetchGitHubParsed<T>(
	url: string,
	token: string,
	decode: (root: JsonValue) => T,
): Promise<T | undefined> {
	const response = await fetch(url, {
		signal: AbortSignal.timeout(10_000),
		headers: {
			Accept: "application/vnd.github+json",
			Authorization: `Bearer ${token}`,
			"X-GitHub-Api-Version": "2022-11-28",
		},
	});
	if (!response.ok) return undefined;
	const parsed = parseJson(await response.text());
	return parsed === undefined ? undefined : decode(parsed);
}

async function resolveCommitTreeFromApi(
	apiUrl: string,
	repository: string,
	token: string,
	sha: string,
): Promise<string | undefined> {
	return await fetchGitHubParsed(
		`${apiUrl}/repos/${repository}/git/commits/${sha}`,
		token,
		decodeCommitTree,
	);
}

async function readRunJobsFromApi(
	apiUrl: string,
	repository: string,
	token: string,
	runId: number,
): Promise<PhaseRunJob[] | undefined> {
	return await fetchGitHubParsed(
		`${apiUrl}/repos/${repository}/actions/runs/${runId}/jobs?filter=latest&per_page=100`,
		token,
		decodeRunJobsResponse,
	);
}

async function readRunArtifactsFromApi(
	apiUrl: string,
	repository: string,
	token: string,
	runId: number,
): Promise<PhaseRunArtifact[] | undefined> {
	return await fetchGitHubParsed(
		`${apiUrl}/repos/${repository}/actions/runs/${runId}/artifacts?per_page=50`,
		token,
		decodeRunArtifactsResponse,
	);
}

async function runCli(): Promise<void> {
	const write = (decision: PhaseReuseDecision) => {
		console.log(`phase reuse: ${decision.reuse} (${decision.reason})`);
		const out = process.env.GITHUB_OUTPUT;
		if (out) {
			appendFileSync(
				out,
				`reuse=${decision.reuse}\nreason=${decision.reason.replaceAll("\n", " ")}\n`,
			);
		}
	};
	const eventName = process.env.GITHUB_EVENT_NAME ?? "";
	const repository = process.env.GITHUB_REPOSITORY ?? "";
	const token = process.env.GITHUB_TOKEN ?? "";
	const targetSha = (process.env.TARGET_SHA ?? process.env.GITHUB_SHA ?? "")
		.trim()
		.toLowerCase();
	const rawRunId = Number(
		process.env.CURRENT_RUN_ID ?? process.env.GITHUB_RUN_ID ?? "",
	);
	const currentRunId = Number.isSafeInteger(rawRunId) ? rawRunId : undefined;
	const workflowBasename = workflowBasenameFromEnv(process.env);
	if (!repository || !token || !SHA.test(targetSha)) {
		write({ reuse: false, reason: "repository, token, or target SHA missing" });
		return;
	}
	const apiUrl = (
		process.env.GITHUB_API_URL ?? "https://api.github.com"
	).replace(/\/+$/u, "");
	const targetTree =
		process.env.TARGET_TREE?.trim() ||
		(await resolveCommitTreeFromApi(apiUrl, repository, token, targetSha)) ||
		"";
	const runs =
		(await fetchGitHubParsed(
			`${apiUrl}/repos/${repository}/actions/workflows/${encodeURIComponent(workflowBasename)}/runs?status=success&per_page=20`,
			token,
			decodeWorkflowRunsResponse,
		)) ?? [];
	const decision = await decidePhaseReuse({
		eventName,
		workflowBasename,
		repository,
		currentRunId,
		targetSha,
		targetTree,
		requiredGateJobs: defaultRequiredGateJobs(workflowBasename),
		runs: runs.slice(0, 12),
		resolveCommitTree: (sha) =>
			resolveCommitTreeFromApi(apiUrl, repository, token, sha),
		readJobs: (runId) => readRunJobsFromApi(apiUrl, repository, token, runId),
		readArtifacts: (runId) =>
			readRunArtifactsFromApi(apiUrl, repository, token, runId),
	});
	write(decision);
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
	await runCli().catch((error) => {
		const message = error instanceof Error ? error.message : String(error);
		console.error(`phase reuse error: ${message}`);
		const out = process.env.GITHUB_OUTPUT;
		if (out) appendFileSync(out, "reuse=false\nreason=phase reuse error\n");
	});
}
