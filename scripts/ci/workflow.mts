import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Plan } from "./ci-lanes.mts";
import { turboCacheEmpty } from "./turbo-invoke.mts";
import {
	distributionCost,
	independentPricingGroups,
	keepsSplit,
	partQueueSeconds,
	receiptBinding,
	validateReceipt,
	validationGroups,
	validationPart,
	verifyAssignments,
	yieldsToMergeGroups,
} from "./validation-pool.mts";

function plan(event: string, base: string): Plan {
	return JSON.parse(
		execFileSync(
			process.execPath,
			[
				"--no-warnings",
				"scripts/ci/ci-lanes.mts",
				"plan",
				`--base=${base}`,
				`--event=${event}`,
			],
			{
				encoding: "utf8",
				env: { ...process.env, GITHUB_OUTPUT: "" },
				stdio: ["ignore", "pipe", "inherit"],
			},
		),
	) as Plan;
}

function dockerLogin(): void {
	execFileSync(
		"docker",
		[
			"login",
			"ghcr.io",
			"-u",
			process.env.GITHUB_ACTOR ?? "",
			"--password-stdin",
		],
		{
			input: process.env.GITHUB_TOKEN ?? "",
			stdio: ["pipe", "inherit", "inherit"],
		},
	);
}

function preferBatchBuildOnCacheMiss(): void {
	if (turboCacheEmpty()) process.env.HOBO_CI_BATCH_BUILD = "1";
}

function runLanes(lanes: string, args: readonly string[] = []): void {
	execFileSync(
		process.execPath,
		[
			"--no-warnings",
			"scripts/ci/ci-lanes.mts",
			"run",
			`--lanes=${lanes}`,
			...args,
		],
		{ stdio: "inherit" },
	);
}

export function remainingLanes(
	event: "pull_request" | "merge_group",
	base: string,
	lanes: string,
): string {
	if (event !== "merge_group" || !process.env.PROVEN_LANE_CHECKPOINT)
		return lanes;
	try {
		return execFileSync(
			"timeout",
			[
				"10s",
				process.execPath,
				"--no-warnings",
				fileURLToPath(new URL("./lane-checkpoints.mts", import.meta.url)),
				"verify",
				lanes,
			],
			{
				encoding: "utf8",
				stdio: ["ignore", "pipe", "inherit"],
				env: { ...process.env, CI_BASE: base },
			},
		).trimEnd();
	} catch {
		return lanes;
	}
}

export function verificationContext() {
	const event = process.env.EVENT_NAME;
	if (event !== "pull_request" && event !== "merge_group") {
		throw new Error("ci:verify requires a pull request or merge group");
	}
	const base =
		event === "pull_request"
			? process.env.PR_STACK_BASE ||
				execFileSync("git", ["rev-parse", "HEAD^1"], {
					encoding: "utf8",
				}).trim()
			: (process.env.MERGE_GROUP_BASE_SHA ?? "");

	return { event, base };
}

export function planVerification(
	event: "pull_request" | "merge_group",
	base: string,
): Plan {
	const file = process.env.RUNNER_TEMP
		? join(process.env.RUNNER_TEMP, "hobo-verification-plan.json")
		: undefined;
	const head = file
		? execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim()
		: "";
	const key = JSON.stringify([event, base, head]);
	if (file) {
		try {
			const saved = JSON.parse(readFileSync(file, "utf8")) as {
				key: string;
				plan: Plan;
			};
			if (saved.key === key) return saved.plan;
		} catch {}
	}
	const start = performance.now();
	const selected = plan(event, base);
	console.log(
		`PR impact gate planning: ${Math.round((performance.now() - start) / 1000)}s`,
	);
	if (file) writeFileSync(file, JSON.stringify({ key, plan: selected }));
	return selected;
}

export function pluginOnly(lanes: string): boolean {
	const ids = new Set(lanes.split(","));
	return (
		ids.has("pr-gate-validation") &&
		[...ids].every((id) =>
			["actions-lock", "secret-scan", "pr-gate-validation"].includes(id),
		)
	);
}

function prepareMergeGroup(): void {
	const { event, base } = verificationContext();
	if (
		event !== "merge_group" ||
		!process.env.PROVEN_LANE_CHECKPOINT ||
		!process.env.GITHUB_OUTPUT
	)
		return;
	const lanes = planVerification(event, base).planned;
	const planned = lanes.join(",");
	const verified = verifyImpact(base, planned);
	const output = checkpointScope(lanes, verified, () =>
		remainingLanes(event, base, planned),
	);
	if (output) appendFileSync(process.env.GITHUB_OUTPUT, output);
}

function verifyImpact(base: string, planned: string): boolean {
	const start = performance.now();
	const verified = execFileSync(
		"timeout",
		[
			"10s",
			process.execPath,
			"--no-warnings",
			fileURLToPath(new URL("./lane-checkpoints.mts", import.meta.url)),
			"impact",
			planned,
		],
		{ encoding: "utf8", env: { ...process.env, CI_BASE: base } },
	).trim();
	console.log(
		`PR impact checkpoint verified=${verified === "true"} elapsed=${Math.round(performance.now() - start)}ms`,
	);
	return verified === "true";
}

export function checkpointScope(
	lanes: readonly string[],
	verifiedImpact: boolean,
	remaining: () => string,
): string {
	if (!verifiedImpact && !validationGroups(lanes).length) return "";
	const pending = remaining();
	if (validationGroups(pending.split(",")).length)
		return verifiedImpact || pending !== lanes.join(",")
			? "redistribute=true\npartial=true\n"
			: "redistribute=true\n";
	return verifiedImpact
		? `verified-impact=true\nplugin-only=${pluginOnly(pending)}\n`
		: "";
}

async function plannerQueueSeconds(): Promise<number | undefined> {
	const {
		GH_TOKEN: token,
		GITHUB_API_URL: api,
		GITHUB_REPOSITORY: repository,
		GITHUB_RUN_ID: run,
		GITHUB_RUN_ATTEMPT: attempt,
		RUNNER_NAME: runner,
	} = process.env;
	if (!token || !api || !repository || !run || !attempt || !runner)
		return undefined;
	try {
		const response = await fetch(
			`${api}/repos/${repository}/actions/runs/${run}/attempts/${attempt}/jobs?per_page=100`,
			{
				headers: {
					accept: "application/vnd.github+json",
					authorization: `Bearer ${token}`,
				},
				signal: AbortSignal.timeout(5000),
			},
		);
		if (!response.ok) return undefined;
		const { jobs } = (await response.json()) as {
			jobs?: {
				runner_name?: string;
				status?: string;
				created_at?: string;
				started_at?: string;
			}[];
		};
		const job = jobs?.find(
			(entry) => entry.runner_name === runner && entry.status === "in_progress",
		);
		if (!job?.created_at || !job.started_at) return undefined;
		const seconds =
			(Date.parse(job.started_at) - Date.parse(job.created_at)) / 1000;
		return Number.isFinite(seconds) ? Math.max(0, seconds) : undefined;
	} catch {
		return undefined;
	}
}

export async function activeMergeGroups(): Promise<number | undefined> {
	const {
		GH_TOKEN: token,
		GITHUB_API_URL: api,
		GITHUB_REPOSITORY: repository,
	} = process.env;
	if (!token || !api || !repository) return undefined;
	try {
		const [queued, running] = await Promise.all(
			["queued", "in_progress"].map(async (status) => {
				const response = await fetch(
					`${api}/repos/${repository}/actions/runs?event=merge_group&status=${status}&per_page=1`,
					{
						headers: {
							accept: "application/vnd.github+json",
							authorization: `Bearer ${token}`,
						},
						signal: AbortSignal.timeout(5000),
					},
				);
				if (!response.ok) return undefined;
				const { total_count: count } = (await response.json()) as {
					total_count?: unknown;
				};
				return Number.isInteger(count) ? (count as number) : undefined;
			}),
		);
		return queued === undefined || running === undefined
			? undefined
			: queued + running;
	} catch {
		return undefined;
	}
}

async function distribute(): Promise<void> {
	const { event, base } = verificationContext();
	if (process.env.PROVEN_LANE_CHECKPOINT || !process.env.GITHUB_OUTPUT) return;
	const selected = planVerification(event, base);
	const planned = validationGroups(selected.planned);
	const workerEvidence = Boolean(
		event === "pull_request" &&
			process.env.GITHUB_REPOSITORY &&
			process.env.PR_HEAD_REPO_FULL_NAME === process.env.GITHUB_REPOSITORY &&
			independentPricingGroups(planned),
	);
	const [queued, mergeGroups] = planned.length
		? await Promise.all([
				plannerQueueSeconds(),
				event === "pull_request" ? activeMergeGroups() : 0,
			])
		: [undefined, 0];
	const yields = yieldsToMergeGroups(event, mergeGroups);
	const groups =
		!yields && keepsSplit(selected.planned, planned, workerEvidence, queued)
			? planned
			: [];
	if (planned.length) {
		const estimate = distributionCost(
			selected.planned,
			planned,
			workerEvidence,
			partQueueSeconds(queued ?? 0),
		);
		console.log(
			`Fabric distribution forecast: ${planned.length} runners, planner queue=${queued ?? "unknown"}s local=${estimate.local}s distributed=${estimate.distributed}s including queue, setup and reporting; merge groups queued or running=${mergeGroups ?? "unknown"}; ${groups.length ? "splitting" : yields ? "running on this runner to leave runners for merge groups" : "running on this runner"}`,
		);
	}
	if (workerEvidence && groups.length)
		appendFileSync(process.env.GITHUB_OUTPUT, "worker-evidence=true\n");
	if (groups.length)
		appendFileSync(
			process.env.GITHUB_OUTPUT,
			`groups=${JSON.stringify(groups)}\nindexes=${JSON.stringify(groups.map((_, i) => i))}\n`,
		);
}

function verify(): void {
	const { event, base } = verificationContext();
	process.env.CI_BASE = base;
	process.env.CI_VERIFIED_PR_BASE = "";
	const selected = planVerification(event, base);
	const buckets = [...selected.buckets, ...selected.privileged];
	const planned = buckets.map((bucket) => bucket.lanes).join(",");
	const output = process.env.GITHUB_OUTPUT;
	const workerEvidence = process.env.HOBO_CI_WORKER_EVIDENCE === "true";
	let lanes = remainingLanes(event, base, planned);
	const index = process.env.HOBO_CI_PART;
	const flags = ["--parallel-workspace", "--stop-on-failure"];
	let claimed: string[] = [];
	const group = validationPart(selected.planned, process.env);
	if (
		workerEvidence &&
		(!group ||
			event !== "pull_request" ||
			!output ||
			!process.env.GITHUB_REPOSITORY ||
			process.env.PR_HEAD_REPO_FULL_NAME !== process.env.GITHUB_REPOSITORY)
	)
		throw new Error("Missing independent PR validation group");
	if (output)
		appendFileSync(output, `planned-lanes=${group?.join(",") ?? planned}\n`);
	if (group) {
		if (event === "merge_group" && process.env.PROVEN_LANE_CHECKPOINT) {
			const pending = new Set(lanes.split(","));
			if (group.some((id) => !planned.split(",").includes(id)))
				throw new Error("Validation group missing from queue plan");
			lanes = group.filter((id) => pending.has(id)).join(",");
			if (!lanes) return;
			if (group.includes("pr-gate-validation")) {
				try {
					process.env.HOBO_CI_VERIFIED_IMPACT = String(
						verifyImpact(base, planned),
					);
				} catch {
					process.env.HOBO_CI_VERIFIED_IMPACT = "false";
				}
			}
		} else lanes = group.join(",");
		if (
			event === "pull_request" &&
			process.env.GITHUB_REPOSITORY &&
			process.env.PR_HEAD_REPO_FULL_NAME === process.env.GITHUB_REPOSITORY
		) {
			flags.push("--distributed");
			const rivet = selected.planned.includes("pricing-gate:1/2");
			if (rivet) flags.push("--rivet-owner");
			const workspaceCount = selected.planned.filter((id) =>
				id.startsWith("workspace-tests:"),
			).length;
			if (
				workspaceCount &&
				(group.includes("pricing-gate:0/2") || group.includes("pr-affected"))
			) {
				const names = execFileSync(
					process.execPath,
					[
						"--no-warnings",
						"scripts/ci/dependent-tests.mts",
						`--whole-suites=${workspaceCount}`,
						`--base=${base}`,
						...(rivet ? ["--rivet-owner"] : []),
					],
					{
						encoding: "utf8",
						input: execFileSync("git", ["diff", "--name-only", base, "HEAD"]),
						env: { ...process.env, GITHUB_HEAD_REF: "", GITHUB_BASE_REF: "" },
					},
				);
				claimed = names
					.split("\n")
					.filter((s) => /^@hobo\/[a-z0-9-]+$/u.test(s));
				flags.push(`--assigned=${claimed.join(",")}`);
			}
		}
	}
	if (
		buckets.some(
			(bucket) =>
				bucket.docker &&
				bucket.lanes.split(",").some((lane) => lanes.split(",").includes(lane)),
		)
	)
		dockerLogin();
	preferBatchBuildOnCacheMiss();
	process.env.HOBO_PR_ROOT_LINT =
		event === "pull_request" && selected.planned.includes("pr-gate-validation")
			? "1"
			: "";
	const execution = performance.now();
	runLanes(lanes, flags);
	console.log(
		`PR impact gate lane execution: ${Math.round((performance.now() - execution) / 1000)}s`,
	);
	if (index) {
		const dir = join(process.env.RUNNER_TEMP ?? "/tmp", "hobo-lanes");
		const results = validateReceipt(
			lanes.split(","),
			JSON.parse(readFileSync(join(dir, "results-local.json"), "utf8")),
		);
		if (workerEvidence) {
			verifyAssignments(claimed, []);
			const revision = execFileSync("git", ["rev-parse", "HEAD"], {
				encoding: "utf8",
			}).trim();
			if (revision !== process.env.GITHUB_SHA)
				throw new Error("Wrong validation revision");
			if (output && group?.includes("pr-gate-validation"))
				appendFileSync(output, "record-worker=true\n");
			return;
		}
		process.env.HOBO_CI_TREE = execFileSync(
			"git",
			["rev-parse", "HEAD^{tree}"],
			{ encoding: "utf8" },
		).trim();
		writeFileSync(
			join(dir, `part-${index}.json`),
			JSON.stringify({
				sha: process.env.GITHUB_SHA,
				binding: receiptBinding(),
				claimed,
				passed:
					flags.includes("--distributed") &&
					lanes.split(",").some((lane) => lane.startsWith("workspace-tests:"))
						? JSON.parse(readFileSync(join(dir, "passed-suites.json"), "utf8"))
						: [],
				results,
			}),
		);
	}
}

function verifyManual(): void {
	const suite = process.env.VERIFICATION_SUITE;
	const event = "workflow_dispatch";
	if (process.env.EVENT_NAME !== event || !suite) {
		throw new Error(
			"ci:verify-manual requires a selected manual verification suite",
		);
	}
	const selected = plan(event, "");
	const lanes = selected.planned.filter(
		(lane) => lane === suite || lane.startsWith(`${suite}:`),
	);
	if (!lanes.length)
		throw new Error(`No manual verification lanes for ${suite}`);
	const buckets = [...selected.buckets, ...selected.privileged];
	if (
		buckets.some(
			(bucket) =>
				bucket.docker &&
				bucket.lanes.split(",").some((lane) => lanes.includes(lane)),
		)
	) {
		dockerLogin();
	}
	if (suite === "release-realize") preferBatchBuildOnCacheMiss();
	runLanes(lanes.join(","));
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	switch (process.argv[2]) {
		case "plan-part": {
			const { event, base } = verificationContext();
			planVerification(event, base);
			break;
		}
		case "distribute":
			await distribute();
			break;
		case "prepare-merge-group":
			prepareMergeGroup();
			break;
		case "verify":
			verify();
			break;
		case "verify-manual":
			verifyManual();
			break;
		default:
			throw new Error("Expected prepare-merge-group, verify or verify-manual");
	}
}
