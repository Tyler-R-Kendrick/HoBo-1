import { spawn, spawnSync } from "node:child_process";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import process from "node:process";

export type LaneNeeds = Readonly<{
	install: boolean;
	browser: boolean;
	java: boolean;
	python: boolean;
	docker: boolean;
	github_token: boolean;
	tools_all: boolean;
	tools: readonly string[];
}>;

export type Privilege = Readonly<{
	permissions: Readonly<Record<string, string>>;
}>;

export type Lane = Readonly<{
	id: string;
	name: string;
	from: string | readonly string[];
	events: readonly string[];
	paths: readonly string[] | undefined;
	turbo: boolean;
	shards: number | undefined;
	seconds: number;
	needs: LaneNeeds;
	privileged: Privilege | null;
	timeout_minutes: number;
	jobs: readonly string[] | undefined;
}>;

export type LaneRun = Readonly<{
	lane: Lane;
	shard?: number | undefined;
	of?: number | undefined;
}>;

export type Bucket = Readonly<{
	name: string;
	lanes: string;
	install: boolean;
	browser: boolean;
	java: boolean;
	python: boolean;
	docker: boolean;
	tools_all: boolean;
	tools: string;
	relay: RelayRequest;
	timeout: number;
	seconds: number;
	permissions?: string | undefined;
}>;

export type RelayRequest =
	| Readonly<{ os: "linux" }>
	| Readonly<{ github: "ubuntu-latest" }>;

export function relayRequest(docker: boolean): RelayRequest {
	return docker ? { github: "ubuntu-latest" } : { os: "linux" };
}

export type Plan = Readonly<{
	planned: readonly string[];
	skipped: readonly { id: string; reason: string }[];
	buckets: readonly Bucket[];
	privileged: readonly Bucket[];
}>;

export const NOT_NEEDED = 78;
export const LANE_DIR = "scripts/ci/lanes";
const DEFAULT_NEEDS: LaneNeeds = {
	install: true,
	browser: false,
	java: false,
	python: false,
	docker: false,
	github_token: false,
	tools_all: false,
	tools: [],
};

export function globToRegExp(glob: string): RegExp {
	let out = "";
	for (let i = 0; i < glob.length; i++) {
		const c = glob[i] ?? "";
		if (c === "*") {
			if (glob[i + 1] === "*") {
				const slash = glob[i + 2] === "/";
				out += slash ? "(?:.*/)?" : ".*";
				i += slash ? 2 : 1;
			} else out += "[^/]*";
		} else if (c === "?") out += "[^/]";
		else if (c === "{") {
			const end = glob.indexOf("}", i);
			const alternatives = glob.slice(i + 1, end).split(",");
			out += `(?:${alternatives.map((a) => a.replace(/[.+^$()|[\]\\]/g, "\\$&")).join("|")})`;
			i = end;
		} else out += c.replace(/[.+^$()|[\]\\]/g, "\\$&");
	}
	return new RegExp(`^${out}$`, "u");
}

export function matchesAny(file: string, globs: readonly string[]): boolean {
	let matched = false;
	for (const glob of globs) {
		const negated = glob.startsWith("!");
		if (globToRegExp(negated ? glob.slice(1) : glob).test(file))
			matched = !negated;
	}
	return matched;
}

type Json =
	| string
	| number
	| boolean
	| null
	| readonly Json[]
	| Readonly<{ [key: string]: Json }>;

type RawLane = Readonly<{
	id?: Json;
	name?: Json;
	from?: Json;
	events?: Json;
	paths?: Json;
	turbo?: Json;
	shards?: Json;
	seconds?: Json;
	needs?: RawNeeds | null;
	privileged?: Readonly<{
		permissions?: Readonly<{ [scope: string]: Json }>;
	}> | null;
	timeout_minutes?: Json;
	jobs?: Json;
}>;
type RawNeeds = Readonly<{ [K in keyof LaneNeeds]?: Json }>;

function strings(value: Json | undefined): string[] | undefined {
	return Array.isArray(value) ? value.map(String) : undefined;
}

function parseNeeds(raw: RawNeeds | null | undefined): LaneNeeds {
	const flag = (key: Exclude<keyof LaneNeeds, "tools">) =>
		raw?.[key] === undefined ? DEFAULT_NEEDS[key] : raw[key] === true;
	return {
		install: flag("install"),
		browser: flag("browser"),
		java: flag("java"),
		python: flag("python"),
		docker: flag("docker"),
		github_token: flag("github_token"),
		tools_all: flag("tools_all"),
		tools: strings(raw?.tools) ?? [],
	};
}

function parsePrivilege(raw: RawLane["privileged"]): Privilege | null {
	if (!raw?.permissions) return null;
	return {
		permissions: Object.fromEntries(
			Object.entries(raw.permissions).map(([scope, level]) => [
				scope,
				String(level),
			]),
		),
	};
}

export const BUCKET_PERMISSIONS = new Map([
	["contents", "read"],
	["packages", "read"],
]);

export function elevated(lane: Lane): boolean {
	return Object.entries(lane.privileged?.permissions ?? {}).some(
		([scope, level]) =>
			level !== "none" && BUCKET_PERMISSIONS.get(scope) !== level,
	);
}

function positive(value: Json | undefined, fallback: number): number {
	const number = Number(value ?? fallback);
	return Number.isFinite(number) && number > 0 ? number : fallback;
}

export function parseLane(text: string, file: string): Lane {
	const raw: RawLane = JSON.parse(text);
	const id = String(raw.id ?? "");
	if (!/^[a-z0-9][a-z0-9-]*$/u.test(id))
		throw new Error(`${file}: lane id must be kebab-case`);
	if (`${id}.json` !== file.split("/").at(-1))
		throw new Error(`${file}: file name must be <id>.json`);
	const events = strings(raw.events);
	if (!events) throw new Error(`${file}: events must be a list`);
	const shards = raw.shards === undefined ? undefined : Number(raw.shards);
	if (
		shards !== undefined &&
		!(Number.isInteger(shards) && shards >= 1 && shards <= 16)
	)
		throw new Error(`${file}: shards must be 1..16`);
	return {
		id,
		name: raw.name === undefined ? id : String(raw.name),
		from: strings(raw.from) ?? String(raw.from ?? ""),
		events,
		paths: strings(raw.paths),
		turbo: raw.turbo === true,
		shards,
		seconds: positive(raw.seconds, 60),
		needs: parseNeeds(raw.needs),
		privileged: parsePrivilege(raw.privileged),
		timeout_minutes: positive(raw.timeout_minutes, 20),
		jobs: strings(raw.jobs),
	};
}

export function loadLanes(dir = LANE_DIR): Lane[] {
	return readdirSync(dir)
		.filter((f) => f.endsWith(".json"))
		.sort()
		.map((f) => parseLane(readFileSync(join(dir, f), "utf8"), join(dir, f)));
}

export type ScopeAnswer = Readonly<{
	needed: boolean;
	shards?: number[] | undefined;
	reason: string;
}>;
export type ScopeRunner = (lane: Lane) => ScopeAnswer;

export function shellScope(dir: string, env: NodeJS.ProcessEnv): ScopeRunner {
	return (lane) => {
		const script = join(dir, `${lane.id}.scope.sh`);
		if (!existsSync(script)) return { needed: true, reason: "no scope script" };
		const result = spawnSync("bash", [script], {
			encoding: "utf8",
			env: { ...env, LANE_ID: lane.id },
			timeout: 120_000,
		});
		const shardLine = /^shards=(\[[0-9, ]*\])$/mu.exec(result.stdout ?? "");
		const shards = shardLine?.[1]
			? (JSON.parse(shardLine[1]) as number[])
			: undefined;
		const said =
			`${result.stdout ?? ""}${result.stderr ?? ""}`
				.trim()
				.split("\n")
				.at(-1) ?? "";
		if (result.status === NOT_NEEDED)
			return { needed: false, reason: said || "scope: not needed" };
		if (result.status === 0) return { needed: true, shards, reason: said };
		return {
			needed: true,
			reason: `scope failed (${result.status ?? result.signal}); planned anyway`,
		};
	};
}

export type PlanInput = Readonly<{
	lanes: readonly Lane[];
	event: string;
	changed: readonly string[] | null;
	attestedJobs: readonly string[];
	scope: ScopeRunner;
	targetSeconds: number;
	maxBuckets: number;
	cpus: number;
}>;

export function bucketCost(runs: readonly LaneRun[], cpus: number): number {
	let serial = 0;
	let longest = 0;
	let total = 0;
	for (const { lane } of runs) {
		total += lane.seconds;
		if (lane.turbo) serial += lane.seconds;
		else longest = Math.max(longest, lane.seconds);
	}
	return Math.max(serial, longest, total / Math.max(1, cpus));
}

function runId(run: LaneRun): string {
	return run.shard === undefined
		? run.lane.id
		: `${run.lane.id}:${run.shard}/${run.of ?? run.lane.shards ?? 1}`;
}

export function mergePermissions(
	privileges: readonly Privilege[],
): Privilege | undefined {
	if (privileges.length === 0) return undefined;
	const rank = (v: string) => (v === "write" ? 2 : v === "read" ? 1 : 0);
	const permissions: Record<string, string> = {};
	for (const privilege of privileges)
		for (const [scope, level] of Object.entries(privilege.permissions))
			if (rank(level) > rank(permissions[scope] ?? "none"))
				permissions[scope] = level;
	return { permissions };
}

function jobTools(runs: readonly LaneRun[]): string {
	if (runs.some(({ lane }) => lane.needs.tools_all)) return "all";
	const tools = new Set<string>();
	for (const { lane } of runs) {
		if (lane.needs.python) tools.add("python");
		for (const tool of lane.needs.tools ?? []) tools.add(tool);
	}
	return [...tools].sort().join(" ");
}

function toBucket(
	name: string,
	runs: readonly LaneRun[],
	cpus: number,
	permissions?: Privilege,
): Bucket {
	const any = (key: Exclude<keyof LaneNeeds, "tools">) =>
		runs.some(({ lane }) => lane.needs[key]);
	const bucket = {
		name,
		lanes: runs.map(runId).join(","),
		install: any("install"),
		browser: any("browser"),
		java: any("java"),
		python: any("python"),
		docker: any("docker"),
		tools_all: any("tools_all"),
		tools: jobTools(runs),
		relay: relayRequest(any("docker")),
		timeout: Math.max(...runs.map(({ lane }) => lane.timeout_minutes)) + 5,
		seconds: Math.round(bucketCost(runs, cpus)),
	};
	return permissions
		? { ...bucket, permissions: JSON.stringify(permissions.permissions) }
		: bucket;
}

export function packBuckets(
	runs: readonly LaneRun[],
	targetSeconds: number,
	maxBuckets: number,
	cpus: number,
): LaneRun[][] {
	if (runs.length === 0) return [];
	const total = runs.reduce((sum, { lane }) => sum + lane.seconds, 0);
	const target = Math.max(targetSeconds, total / cpus / maxBuckets);
	const sorted = [...runs].sort(
		(a, b) =>
			b.lane.seconds - a.lane.seconds || runId(a).localeCompare(runId(b)),
	);
	const buckets: LaneRun[][] = [];
	for (const run of sorted) {
		let best: LaneRun[] | undefined;
		let bestCost = Number.POSITIVE_INFINITY;
		for (const bucket of buckets) {
			const cost = bucketCost([...bucket, run], cpus);
			if (cost <= target && cost < bestCost) {
				best = bucket;
				bestCost = cost;
			}
		}
		if (best) best.push(run);
		else if (buckets.length < maxBuckets) buckets.push([run]);
		else {
			const cheapest = buckets.reduce((a, b) =>
				bucketCost(a, cpus) <= bucketCost(b, cpus) ? a : b,
			);
			cheapest.push(run);
		}
	}
	return buckets;
}

export function plan(input: PlanInput): Plan {
	const skipped: { id: string; reason: string }[] = [];
	const runs: LaneRun[] = [];
	for (const lane of input.lanes) {
		if (!lane.events.includes(input.event)) continue;
		const covered =
			(lane.jobs ?? []).length > 0 &&
			(lane.jobs ?? []).every((job) => input.attestedJobs.includes(job));
		if (covered) {
			skipped.push({
				id: lane.id,
				reason: "covered by a verified signed local run",
			});
			continue;
		}
		if (
			input.changed &&
			lane.paths &&
			!input.changed.some((f) => matchesAny(f, lane.paths ?? []))
		) {
			skipped.push({
				id: lane.id,
				reason: "no changed file matches its paths",
			});
			continue;
		}
		const answer = input.scope(lane);
		if (!answer.needed) {
			skipped.push({ id: lane.id, reason: answer.reason });
			continue;
		}
		if (lane.shards === undefined) {
			runs.push({ lane });
			continue;
		}
		const all = Array.from({ length: lane.shards }, (_, i) => i);
		const chosen = (answer.shards ?? all).filter((i) => all.includes(i));
		if (chosen.length === 0)
			skipped.push({ id: lane.id, reason: "scope planned no shards" });
		for (const shard of chosen)
			runs.push({
				lane,
				shard,
				of: answer.shards ? chosen.length : lane.shards,
			});
	}
	const standard = runs.filter(({ lane }) => !elevated(lane));
	const privileged = runs.filter(({ lane }) => elevated(lane));
	const buckets = packBuckets(
		standard,
		input.targetSeconds,
		input.maxBuckets,
		input.cpus,
	).map((bucket, i) =>
		withinQueue(toBucket(`lanes-${i + 1}`, bucket, input.cpus), input.event),
	);
	return {
		planned: runs.map(runId),
		skipped,
		buckets,
		privileged:
			privileged.length === 0
				? []
				: [
						withinQueue(
							toBucket(
								"privileged",
								privileged,
								input.cpus,
								mergePermissions(
									privileged
										.map((run) => run.lane.privileged)
										.filter((p): p is Privilege => p !== null),
								),
							),
							input.event,
						),
					],
	};
}

export function laneEnv(env: NodeJS.ProcessEnv, lane: Lane): NodeJS.ProcessEnv {
	return lane.needs.github_token
		? { ...env }
		: Object.fromEntries(
				Object.entries(env).filter(([name]) => !name.endsWith("_TOKEN")),
			);
}

export const MERGE_QUEUE_TIMEOUT_MINUTES = 45;

export const RUN_LIMIT_SECONDS = 600;
export const BUCKET_SETUP_SECONDS = 120;
export const LANE_BUDGET_SECONDS = RUN_LIMIT_SECONDS - BUCKET_SETUP_SECONDS;
export const MAX_BUCKETS = 16;

export function overBudget(
	buckets: readonly Bucket[],
	budget: number,
): readonly Bucket[] {
	return buckets.filter((bucket) => bucket.seconds > budget);
}

function withinQueue(bucket: Bucket, event: string): Bucket {
	return event.startsWith("merge_group")
		? {
				...bucket,
				timeout: Math.min(bucket.timeout, MERGE_QUEUE_TIMEOUT_MINUTES),
			}
		: bucket;
}

export function changedFiles(base: string): string[] | null {
	if (!/^[0-9a-f]{40}$/u.test(base)) return null;
	const diff = spawnSync(
		"git",
		["diff", "--name-only", "--no-renames", base, "HEAD"],
		{
			encoding: "utf8",
			maxBuffer: 64 * 1024 * 1024,
		},
	);
	if (diff.status !== 0) return null;
	return diff.stdout.split("\n").filter(Boolean);
}

function arg(args: readonly string[], name: string, fallback = ""): string {
	const hit = args.find((a) => a.startsWith(`--${name}=`));
	return hit === undefined ? fallback : hit.slice(name.length + 3);
}

function output(name: string, value: string): void {
	const file = process.env.GITHUB_OUTPUT;
	if (file) appendFileSync(file, `${name}=${value}\n`);
}

function summary(text: string): void {
	const file = process.env.GITHUB_STEP_SUMMARY;
	if (file) appendFileSync(file, `${text}\n`);
}

function planCommand(args: readonly string[]): number {
	const lanes = loadLanes(arg(args, "dir", LANE_DIR));
	const base = arg(args, "base", process.env.CI_BASE ?? "");
	const attested = JSON.parse(
		arg(args, "attested-jobs", "[]") || "[]",
	) as string[];
	const result = plan({
		lanes,
		event: arg(args, "event", process.env.EVENT_NAME ?? ""),
		changed: changedFiles(base),
		attestedJobs: attested,
		scope: shellScope(arg(args, "dir", LANE_DIR), {
			...process.env,
			CI_BASE: base,
		}),
		targetSeconds: Number(
			arg(args, "target-seconds", String(LANE_BUDGET_SECONDS)),
		),
		maxBuckets: Number(arg(args, "max-buckets", String(MAX_BUCKETS))),
		cpus: Number(arg(args, "cpus", "4")),
	});
	output("buckets", JSON.stringify(result.buckets));
	output("privileged", JSON.stringify(result.privileged));
	output("planned", JSON.stringify(result.planned));
	output("any", String(result.buckets.length > 0));
	output("any-privileged", String(result.privileged.length > 0));
	const slow = overBudget(
		[...result.buckets, ...result.privileged],
		LANE_BUDGET_SECONDS,
	);
	for (const bucket of slow)
		process.stderr.write(
			`::warning::${bucket.name} plans ${bucket.seconds}s of lanes, over the ${LANE_BUDGET_SECONDS}s that keeps a run within ${RUN_LIMIT_SECONDS / 60} minutes (${bucket.lanes})\n`,
		);
	summary(
		[
			"### Planned lanes",
			"",
			"| bucket | lanes | relay | est. s |",
			"|---|---|---|---|",
			...[...result.buckets, ...result.privileged].map(
				(b) =>
					`| ${b.name} | ${b.lanes} | ${Object.entries(b.relay)
						.map(([key, value]) => `${key}: ${value}`)
						.join(", ")} | ${b.seconds} |`,
			),
			"",
			"<details><summary>Not planned</summary>",
			"",
			...result.skipped.map((s) => `- \`${s.id}\`: ${s.reason}`),
			"",
			"</details>",
		].join("\n"),
	);
	process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
	return 0;
}

export type LaneResult = Readonly<{
	id: string;
	status: "passed" | "failed" | "not-needed";
	code: number;
	seconds: number;
}>;

function runOne(run: string, dir: string, root: string): Promise<LaneResult> {
	const [id, shardSpec] = run.split(":");
	const [shard, shards] = (shardSpec ?? "").split("/");
	const laneId = id ?? run;
	const slug = run.replace(/[:/]/gu, "-");
	const tmp = join(root, "tmp", slug);
	const artifacts = join(root, "artifacts", slug);
	mkdirSync(tmp, { recursive: true });
	mkdirSync(artifacts, { recursive: true });
	const lane = parseLane(
		readFileSync(join(dir, `${laneId}.json`), "utf8"),
		join(dir, `${laneId}.json`),
	);
	const log = join(root, `${slug}.log`);
	const env: NodeJS.ProcessEnv = {
		...laneEnv(process.env, lane),
		LANE_ID: laneId,
		LANE_TMP: tmp,
		LANE_ARTIFACTS: artifacts,
	};
	if (shardSpec !== undefined) {
		env.LANE_SHARD = shard;
		env.LANE_SHARDS = shards || String(lane.shards ?? 1);
	}
	const started = Date.now();
	return new Promise((resolve) => {
		const child = spawn("bash", [join(dir, `${laneId}.sh`)], {
			env,
			stdio: ["ignore", "pipe", "pipe"],
		});
		const timer = setTimeout(
			() => child.kill("SIGTERM"),
			lane.timeout_minutes * 60_000,
		);
		child.stdout.on("data", (chunk: Buffer) => appendFileSync(log, chunk));
		child.stderr.on("data", (chunk: Buffer) => appendFileSync(log, chunk));
		child.on("close", (code, signal) => {
			clearTimeout(timer);
			const exit = code ?? (signal ? 124 : 1);
			const status =
				exit === 0 ? "passed" : exit === NOT_NEEDED ? "not-needed" : "failed";
			const text = existsSync(log) ? readFileSync(log, "utf8") : "";
			process.stdout.write(
				`::group::${status === "failed" ? "❌" : status === "passed" ? "✅" : "➖"} ${lane.name} (${run}) ${Math.round((Date.now() - started) / 1000)}s\n${text}\n::endgroup::\n`,
			);
			if (status === "failed")
				process.stdout.write(
					`::error title=lane ${run} failed::${lane.name} exited ${exit}\n`,
				);
			resolve({
				id: run,
				status,
				code: exit,
				seconds: Math.round((Date.now() - started) / 1000),
			});
		});
	});
}

export async function runLanes(
	list: readonly string[],
	dir: string,
	root: string,
	jobs: number,
	isTurbo: (run: string) => boolean,
): Promise<LaneResult[]> {
	const serial = list.filter(isTurbo);
	const parallel = list.filter((run) => !isTurbo(run));
	const results: LaneResult[] = [];
	const serialDone = (async () => {
		for (const run of serial) results.push(await runOne(run, dir, root));
	})();
	const queue = [...parallel];
	const workers = Array.from(
		{ length: Math.max(1, Math.min(jobs, queue.length)) },
		async () => {
			for (let run = queue.shift(); run !== undefined; run = queue.shift())
				results.push(await runOne(run, dir, root));
		},
	);
	await Promise.all([serialDone, ...workers]);
	return results;
}

async function runCommand(args: readonly string[]): Promise<number> {
	const dir = arg(args, "dir", LANE_DIR);
	const list = arg(args, "lanes").split(",").filter(Boolean);
	const root = arg(
		args,
		"out",
		join(process.env.RUNNER_TEMP ?? "/tmp", "hobo-lanes"),
	);
	mkdirSync(root, { recursive: true });
	const lanes = new Map(loadLanes(dir).map((lane) => [lane.id, lane]));
	for (const run of list)
		if (!lanes.has(run.split(":")[0] ?? ""))
			throw new Error(`unknown lane ${run}`);
	const results = await runLanes(
		list,
		dir,
		root,
		Number(arg(args, "jobs", String(availableParallelism()))),
		(run) => lanes.get(run.split(":")[0] ?? "")?.turbo === true,
	);
	writeFileSync(
		join(root, `results-${arg(args, "bucket", "local")}.json`),
		JSON.stringify(results),
	);
	summary(
		[
			`### Lanes (${arg(args, "bucket", "local")})`,
			"",
			"| lane | result | s |",
			"|---|---|---|",
			...results.map((r) => `| ${r.id} | ${r.status} | ${r.seconds} |`),
		].join("\n"),
	);
	return results.some((r) => r.status === "failed") ? 1 : 0;
}

if (import.meta.url === `file://${process.argv[1]}`) {
	const [command, ...rest] = process.argv.slice(2);
	const run =
		command === "plan"
			? Promise.resolve(planCommand(rest))
			: command === "run"
				? runCommand(rest)
				: Promise.reject(new Error("usage: ci-lanes.mts plan|run [--flags]"));
	run.then(
		(code) => process.exit(code),
		(error: Error) => {
			process.stderr.write(`${error.message}\n`);
			process.exit(2);
		},
	);
}
