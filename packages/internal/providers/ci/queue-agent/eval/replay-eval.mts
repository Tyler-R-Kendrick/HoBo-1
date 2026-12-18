import { execFileSync } from "node:child_process";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { createAnthropic } from "@ai-sdk/anthropic";
import { agentPolicies } from "@hobo/ci-agent-core/config";
import { createGitWorkspace } from "@hobo/ci-agent-core/git";
import {
	type ConflictFile,
	type EngineRequest,
	type ResolutionEngine,
	resolveConflicts,
} from "@hobo/ci-agent-core/resolver";
import {
	createGateway,
	type LanguageModelMiddleware,
	wrapLanguageModel,
} from "ai";
import { createAiSdkEngine } from "../dist/ai-sdk-engine.js";
import { parseAgentConfig } from "../dist/config.js";

type Case = Readonly<{
	id: string;
	size: string;
	merge: string;
	ours: string;
	theirs: string;
	paths: readonly string[];
	regions: number;
}>;

type Call = Readonly<{
	inputNoCache: number;
	cacheRead: number;
	cacheWrite: number;
	output: number;
	reasoning: number;
	finish: string;
	ms: number;
}>;

type Price = Readonly<{
	input: number;
	cacheWrite: number;
	cacheRead: number;
	output: number;
}>;

const PRICES_PER_MILLION = {
	"claude-opus-5-5": { input: 4, cacheWrite: 5, cacheRead: 0.2, output: 20 },
	"claude-sonnet-5-5": {
		input: 2,
		cacheWrite: 2.5,
		cacheRead: 0.1,
		output: 10,
	},
	"claude-haiku-5-5": {
		input: 0.1,
		cacheWrite: 0.125,
		cacheRead: 0.01,
		output: 0.5,
	},
} satisfies Readonly<Record<string, Price>>;
type PricedModel = keyof typeof PRICES_PER_MILLION;
const isPriced = (model: string | undefined): model is PricedModel =>
	model !== undefined && Object.hasOwn(PRICES_PER_MILLION, model);
const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
const VIAS = ["anthropic", "ant", "gateway"] as const;
type Effort = (typeof EFFORTS)[number];
const STUBS = new Set(["stub-ours", "stub-theirs"]);

function options() {
	const values = new Map<string, string>();
	const argv = process.argv.slice(2);
	for (let index = 0; index < argv.length; index += 2) {
		const name = argv[index]?.replace(/^--/, "");
		const value = argv[index + 1];
		if (!name || value === undefined)
			throw new Error(`missing value for ${argv[index]}`);
		values.set(name, value);
	}
	const variant = values.get("variant") ?? "stub-ours";
	const model = values.get("model");
	const effort = values.get("effort") as Effort | undefined;
	if (!STUBS.has(variant) && !isPriced(model))
		throw new Error(
			`--model must be one of ${Object.keys(PRICES_PER_MILLION).join(", ")}`,
		);
	if (effort !== undefined && !EFFORTS.includes(effort))
		throw new Error(`--effort must be one of ${EFFORTS.join(", ")}`);
	return {
		variant,
		model,
		effort,
		reps: Number(values.get("reps") ?? 1),
		concurrency: Number(values.get("concurrency") ?? 4),
		only: values.get("cases")?.split(","),
		via: VIAS.find((via) => via === values.get("via")) ?? "anthropic",
	};
}

const settings = options();
const here = new URL(".", import.meta.url).pathname;
const repository = execFileSync("git", ["rev-parse", "--show-toplevel"], {
	encoding: "utf8",
}).trim();
const config = parseAgentConfig(
	JSON.stringify(
		JSON.parse(readFileSync(`${repository}/.hobo/ci.json`, "utf8")).agent,
	),
);
const { resolution: policy, budget } = agentPolicies(config);
const workspace = createGitWorkspace({ directory: repository });
const cases = (
	JSON.parse(readFileSync(`${here}cases.json`, "utf8")) as Case[]
).filter((entry) => !settings.only || settings.only.includes(entry.id));
for (const entry of cases)
	for (const commit of [entry.merge, entry.ours, entry.theirs])
		try {
			execFileSync("git", [
				"-C",
				repository,
				"cat-file",
				"-e",
				`${commit}^{commit}`,
			]);
		} catch {
			throw new Error(
				`${entry.id}: commit ${commit} is missing; fetch the pull request heads as eval/README.md says`,
			);
		}

function stubEngine(side: "ours" | "theirs"): ResolutionEngine {
	return {
		id: settings.variant,
		model: settings.variant,
		resolve: async (request: EngineRequest) => ({
			regions: request.regions.map((region) => ({
				id: region.id,
				resolution: region[side],
				confidence: 1,
			})),
			usage: { inputTokens: 0, outputTokens: 0 },
		}),
	};
}

function claudeEngine(model: string, calls: Call[]): ResolutionEngine {
	const middleware: LanguageModelMiddleware = {
		specificationVersion: "v4",
		transformParams: async ({ params }) =>
			settings.effort === undefined
				? params
				: {
						...params,
						providerOptions: {
							...params.providerOptions,
							anthropic: {
								...params.providerOptions?.anthropic,
								effort: settings.effort,
							},
						},
					},
		wrapGenerate: async ({ doGenerate }) => {
			const started = performance.now();
			const result = await doGenerate();
			calls.push({
				inputNoCache: result.usage.inputTokens.noCache ?? 0,
				cacheRead: result.usage.inputTokens.cacheRead ?? 0,
				cacheWrite: result.usage.inputTokens.cacheWrite ?? 0,
				output: result.usage.outputTokens.total ?? 0,
				reasoning: result.usage.outputTokens.reasoning ?? 0,
				finish: result.finishReason.raw ?? result.finishReason.unified,
				ms: Math.round(performance.now() - started),
			});
			return result;
		},
	};
	return createAiSdkEngine({
		id: settings.variant,
		modelName: model,
		model: wrapLanguageModel({
			model:
				settings.via === "gateway"
					? createGateway()(
							`anthropic/${model.replace(/-(\d+)-(\d+)$/, "-$1.$2")}`,
						)
					: settings.via === "ant"
						? antSignInProvider()(model)
						: createAnthropic()(model),
			middleware,
		}),
	});
}

const ANT_TOKEN_LIFETIME_MS = 240_000;

function antSignInProvider() {
	let accessToken = "";
	let fetchedAt = 0;
	return createAnthropic({
		authToken: () => {
			if (Date.now() - fetchedAt > ANT_TOKEN_LIFETIME_MS) {
				accessToken = execFileSync(
					"ant",
					["auth", "print-credentials", "--access-token"],
					{ encoding: "utf8" },
				).trim();
				fetchedAt = Date.now();
			}
			return accessToken;
		},
	});
}

const normalize = (text: string) =>
	text.replace(/[ \t]+$/gm, "").replace(/\n+$/, "\n");

function cost(calls: readonly Call[]): number {
	const price = isPriced(settings.model)
		? PRICES_PER_MILLION[settings.model]
		: undefined;
	if (!price) return 0;
	return calls.reduce(
		(sum, call) =>
			sum +
			(call.inputNoCache * price.input +
				call.cacheWrite * price.cacheWrite +
				call.cacheRead * price.cacheRead +
				call.output * price.output) /
				1e6,
		0,
	);
}

const out = `${here}.tmp/runs/${settings.variant}`;
if (existsSync(out)) throw new Error(`${out} exists; choose another --variant`);
mkdirSync(`${out}/differs`, { recursive: true });

async function runCase(entry: Case, rep: number) {
	const trial = await workspace.trial(entry.ours, entry.theirs);
	const calls: Call[] = [];
	const failures: unknown[] = [];
	const started = performance.now();
	const engine =
		settings.variant === "stub-ours" || settings.variant === "stub-theirs"
			? stubEngine(settings.variant === "stub-ours" ? "ours" : "theirs")
			: claudeEngine(settings.model as string, calls);
	const result = await resolveConflicts({
		files: trial.files as readonly ConflictFile[],
		policy,
		budget,
		engines: [engine],
		remainingTokens: Number.MAX_SAFE_INTEGER,
		oursLabel: "pull request",
		theirsLabel: "base branch",
		onEngineFailure: (failure) => failures.push(failure),
	});
	const differing: { path: string; content: string }[] = [];
	if (result.outcome === "resolved")
		for (const file of result.files)
			if (
				normalize(file.content) !==
				normalize((await workspace.read(entry.merge, file.path)) ?? "")
			)
				differing.push({ path: file.path, content: file.content });
	if (differing.length)
		writeFileSync(
			`${out}/differs/${entry.id}-r${rep}.json`,
			`${JSON.stringify(differing, null, "\t")}\n`,
		);
	const outcome =
		result.outcome === "resolved"
			? differing.length
				? "differs"
				: "correct"
			: result.outcome === "abstained"
				? "deferred"
				: "error";
	return {
		case_id: entry.id,
		size: entry.size,
		variant: settings.variant,
		model: settings.model ?? settings.variant,
		effort: settings.effort ?? "default",
		rep,
		outcome,
		reason: result.outcome === "resolved" ? undefined : result.reason,
		failures,
		differing: differing.map((file) => file.path),
		calls,
		truncated: calls.filter((call) => call.finish === "max_tokens").length,
		input_tokens: calls.reduce(
			(sum, call) => sum + call.inputNoCache + call.cacheRead + call.cacheWrite,
			0,
		),
		output_tokens: calls.reduce((sum, call) => sum + call.output, 0),
		reasoning_tokens: calls.reduce((sum, call) => sum + call.reasoning, 0),
		cost_usd: Number(cost(calls).toFixed(6)),
		wall_ms: Math.round(performance.now() - started),
	};
}

type Row = Awaited<ReturnType<typeof runCase>>;
const jobs = cases.flatMap((entry) =>
	Array.from({ length: settings.reps }, (_, rep) => () => runCase(entry, rep)),
);
const rows: Row[] = [];
let next = 0;
await Promise.all(
	Array.from(
		{ length: Math.min(settings.concurrency, jobs.length) },
		async () => {
			for (let job = jobs[next++]; job; job = jobs[next++]) {
				const row = await job();
				rows.push(row);
				appendFileSync(`${out}/results.jsonl`, `${JSON.stringify(row)}\n`);
				process.stderr.write(
					`${row.case_id} r${row.rep} ${row.outcome} $${row.cost_usd}\n`,
				);
			}
		},
	),
);

const graded = rows.filter((row) => row.outcome !== "error");
const share = (outcome: string) =>
	graded.length
		? Number(
				(
					graded.filter((row) => row.outcome === outcome).length / graded.length
				).toFixed(3),
			)
		: 0;
const total = rows.reduce((sum, row) => sum + row.cost_usd, 0);
const correct = graded.filter((row) => row.outcome === "correct").length;
const mean = (pick: (row: Row) => number) =>
	Math.round(
		rows.reduce((sum, row) => sum + pick(row), 0) / Math.max(rows.length, 1),
	);
const summary = {
	variant: settings.variant,
	model: settings.model ?? settings.variant,
	effort: settings.effort ?? "default",
	cases: cases.length,
	reps: settings.reps,
	graded_runs: graded.length,
	errors: rows.length - graded.length,
	correct_rate: share("correct"),
	differs_rate: share("differs"),
	deferred_rate: share("deferred"),
	noise_floor_95: graded.length
		? Number((1 / Math.sqrt(graded.length)).toFixed(3))
		: null,
	truncated_calls: rows.reduce((sum, row) => sum + row.truncated, 0),
	total_cost_usd: Number(total.toFixed(4)),
	cost_per_case_usd: Number((total / Math.max(rows.length, 1)).toFixed(5)),
	cost_per_correct_usd: correct ? Number((total / correct).toFixed(5)) : null,
	mean_output_tokens: mean((row) => row.output_tokens),
	mean_reasoning_tokens: mean((row) => row.reasoning_tokens),
};
writeFileSync(
	`${out}/summary.json`,
	`${JSON.stringify(summary, null, "\t")}\n`,
);
console.log(JSON.stringify(summary, null, "\t"));
