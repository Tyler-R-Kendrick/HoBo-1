import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

export type Pull = Readonly<{
	number: number;
	title: string;
	branch: string;
	base: string;
	head: string;
	draft: boolean;
}>;

export type Stack = Readonly<{ bottom: Pull; layers: readonly Pull[] }>;

export type Plan = Readonly<{
	bottom: Pull;
	ready: readonly Pull[];
	held: readonly Pull[];
}>;

export type MergeMethod = "merge" | "squash";

export type Gh = Readonly<{
	pulls(): Pull[];
	mergeMethod(): MergeMethod;
	allowsMergeCommits?(): boolean;
	mergeLayer?(layer: Pull): LandResult;
	landStack(top: Pull, method?: MergeMethod): LandResult;
	settle(top: Pull, request: string): LandResult;
}>;

export type LandResult = Readonly<{
	status: "pending" | "merged" | "enqueued" | "failed";
	message: string;
	request?: string | undefined;
}>;

export function stacks(pulls: readonly Pull[], trunk = "main"): Stack[] {
	const children = new Map<string, Pull[]>();
	for (const pull of pulls)
		children.set(pull.base, [...(children.get(pull.base) ?? []), pull]);
	return pulls
		.filter((pull) => pull.base === trunk)
		.sort((a, b) => a.number - b.number)
		.map((bottom) => {
			const layers: Pull[] = [];
			const seen = new Set([bottom.branch]);
			let top = bottom;
			for (;;) {
				const next = children.get(top.branch) ?? [];
				const only = next[0];
				if (next.length !== 1 || !only || seen.has(only.branch)) break;
				seen.add(only.branch);
				layers.push(only);
				top = only;
			}
			return { bottom, layers };
		});
}

export function plan(stack: Stack, maxLayers = Number.POSITIVE_INFINITY): Plan {
	if (stack.bottom.draft)
		return { bottom: stack.bottom, ready: [], held: stack.layers };
	const draft = stack.layers.findIndex((layer) => layer.draft);
	const end = Math.min(
		draft === -1 ? stack.layers.length : draft,
		Math.max(0, Math.floor(maxLayers)),
	);
	return {
		bottom: stack.bottom,
		ready: stack.layers.slice(0, end),
		held: stack.layers.slice(end),
	};
}

export function layersBelow(planned: Plan, pull: number): Plan {
	const at = planned.ready.findIndex((layer) => layer.number === pull);
	if (at === -1) return planned;
	return {
		bottom: planned.bottom,
		ready: planned.ready.slice(0, at),
		held: [...planned.ready.slice(at), ...planned.held],
	};
}

const notDescendant = /PR #(\d+)'s branch is not a linear descendant/u;
const queueRefusesMethod = /Custom merge params are not supported/u;

export function top(planned: Plan): Pull {
	return planned.ready.at(-1) ?? planned.bottom;
}

export function describe(plans: readonly Plan[]): string {
	return plans
		.map((planned) =>
			[
				planned.bottom.draft
					? `#${planned.bottom.number} is a draft; its stack waits`
					: `#${planned.bottom.number}..#${top(planned).number} land as one unit (${planned.ready.length + 1} pull request(s))`,
				planned.held.length
					? `  #${planned.held[0]?.number} and ${planned.held.length - 1} above it wait`
					: "",
			]
				.filter(Boolean)
				.join("\n"),
		)
		.join("\n");
}

export function land(
	gh: Gh,
	options: Readonly<{
		apply: boolean;
		only?: number | undefined;
		maxLayers?: number | undefined;
	}>,
): string[] {
	const plans = stacks(gh.pulls())
		.filter(
			(stack) =>
				options.only === undefined ||
				[stack.bottom, ...stack.layers].some(
					(pull) => pull.number === options.only,
				),
		)
		.map((stack) => plan(stack, options.maxLayers));
	const report = [describe(plans)];
	if (!options.apply) return report;
	const method = gh.mergeMethod();
	const layerMerges =
		method === "squash" &&
		gh.mergeLayer !== undefined &&
		gh.allowsMergeCommits?.() === true;
	for (const planned of plans) {
		if (planned.bottom.draft) continue;
		report.push(
			...(layerMerges
				? mergeLayersThenQueue(gh, planned, method, options.maxLayers)
				: landOne(gh, planned, method, options.maxLayers)),
		);
	}
	return report;
}

function currentStack(gh: Gh, bottom: number): Stack | undefined {
	return stacks(gh.pulls()).find((stack) => stack.bottom.number === bottom);
}

function mergeLayersThenQueue(
	gh: Gh,
	planned: Plan,
	method: MergeMethod,
	maxLayers: number | undefined,
): string[] {
	const report: string[] = [];
	for (const wanted of [...planned.ready].reverse()) {
		const layer = currentStack(gh, planned.bottom.number)?.layers.find(
			(candidate) => candidate.number === wanted.number,
		);
		if (!layer) {
			report.push(
				`#${wanted.number}: refused: it left its stack before it merged`,
			);
			return report;
		}
		const result = gh.mergeLayer?.(layer) ?? {
			status: "failed",
			message: "no layer merge",
		};
		report.push(`#${layer.number}: ${result.status} ${result.message}`.trim());
		if (result.status !== "merged") return report;
	}
	const bottom =
		currentStack(gh, planned.bottom.number)?.bottom ?? planned.bottom;
	return [
		...report,
		...landOne(gh, { bottom, ready: [], held: [] }, method, maxLayers),
	];
}

function landOne(
	gh: Gh,
	first: Plan,
	method: MergeMethod,
	maxLayers: number | undefined,
): string[] {
	const report: string[] = [];
	let planned: Plan | undefined = first;
	for (let segment = 0; planned && segment < 1000; segment++) {
		const last = top(planned);
		let result: LandResult;
		try {
			const attempt = (chosen?: MergeMethod) => {
				const answer = gh.landStack(last, chosen);
				return answer.status === "pending" && answer.request
					? gh.settle(last, answer.request)
					: answer;
			};
			result = attempt(method);
			if (result.status === "failed" && queueRefusesMethod.test(result.message))
				result = attempt();
		} catch (error) {
			report.push(
				`#${last.number}: refused: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`,
			);
			return report;
		}
		report.push(`#${last.number}: ${result.status} ${result.message}`.trim());
		const broken = notDescendant.exec(result.message)?.[1];
		if (result.status === "failed" && broken) {
			const shorter = layersBelow(planned, Number(broken));
			if (shorter.ready.length === planned.ready.length) return report;
			report.push(
				`  #${broken} is not a descendant of the layer below it; landing the layers under it first`,
			);
			planned = shorter;
			continue;
		}
		if (result.status !== "merged" || last === planned.bottom) return report;
		const bottom: number = planned.bottom.number;
		const next: Stack | undefined = stacks(gh.pulls()).find(
			(stack) => stack.bottom.number === bottom,
		);
		planned = next ? plan(next, maxLayers) : undefined;
	}
	return report;
}

type Run = (command: string, ...args: string[]) => string;

function parseResult(text: string): LandResult {
	const answer = JSON.parse(text);
	const status = ["pending", "merged", "enqueued", "failed"].find(
		(candidate) => candidate === answer?.status,
	);
	if (
		status !== "pending" &&
		status !== "merged" &&
		status !== "enqueued" &&
		status !== "failed"
	)
		throw new Error(`Unexpected merge answer: ${text.slice(0, 200)}`);
	return {
		status,
		message: String(answer?.details?.message ?? ""),
		request:
			answer?.details?.uuid === undefined
				? undefined
				: String(answer.details.uuid),
	};
}

function parsePulls(text: string): Pull[] {
	const rows = JSON.parse(text);
	if (!Array.isArray(rows)) throw new Error("Expected a list of pull requests");
	return rows.map((row) => ({
		number: Number(row.number),
		title: String(row.title),
		branch: String(row.head?.ref),
		base: String(row.base?.ref),
		head: String(row.head?.sha),
		draft: row.draft === true,
	}));
}

export function allowedMethod(
	repositoryAllowsMerge: boolean,
	rulesJson: string,
): MergeMethod {
	const rules: unknown = JSON.parse(rulesJson);
	const allowed = (Array.isArray(rules) ? rules : [])
		.filter((rule) => rule?.type === "pull_request")
		.flatMap((rule) => rule?.parameters?.allowed_merge_methods ?? []);
	const rulesetAllowsMerge = allowed.length === 0 || allowed.includes("merge");
	return repositoryAllowsMerge && rulesetAllowsMerge ? "merge" : "squash";
}

export function github(run: Run, repo: string): Gh {
	const api = (...args: string[]) => run("gh", "api", ...args);
	return {
		pulls() {
			const all: Pull[] = [];
			for (let page = 1; ; page++) {
				const rows = parsePulls(
					api(`repos/${repo}/pulls?state=open&per_page=100&page=${page}`),
				);
				all.push(...rows);
				if (rows.length < 100) return all;
			}
		},
		allowsMergeCommits() {
			return (
				api(`repos/${repo}`, "--jq", ".allow_merge_commit").trim() === "true"
			);
		},
		mergeLayer(layer) {
			try {
				const answer = JSON.parse(
					api(
						"-X",
						"PUT",
						`repos/${repo}/pulls/${layer.number}/merge`,
						"-f",
						`sha=${layer.head}`,
						"-f",
						"merge_method=merge",
					),
				);
				return {
					status: answer?.merged === true ? "merged" : "failed",
					message: String(answer?.message ?? ""),
				};
			} catch (error) {
				return {
					status: "failed",
					message:
						error instanceof Error
							? (error.message.split("\n")[0] ?? "")
							: String(error),
				};
			}
		},
		mergeMethod() {
			return allowedMethod(
				api(`repos/${repo}`, "--jq", ".allow_merge_commit").trim() === "true",
				api(`repos/${repo}/rules/branches/main`),
			);
		},
		landStack(last, method) {
			return parseResult(
				api(
					"-X",
					"PUT",
					`repos/${repo}/pulls/${last.number}/merge-async`,
					"-f",
					`sha=${last.head}`,
					...(method ? ["-f", `merge_method=${method}`] : []),
				),
			);
		},
		settle(last, request) {
			for (let poll = 0; poll < 90; poll++) {
				Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20_000);
				const result = parseResult(
					api(`repos/${repo}/pulls/${last.number}/merge-async/${request}`),
				);
				if (result.status !== "pending") return result;
			}
			return {
				status: "pending",
				message: "still pending after 30 minutes",
				request,
			};
		},
	};
}

export function parseArgs(args: readonly string[]) {
	let apply = false;
	let only: number | undefined;
	let maxLayers: number | undefined;
	let repo = "Hobo-Labs/HoBo";
	for (const arg of args) {
		const [flag, value] = arg.split("=", 2);
		if (arg === "--") continue;
		if (arg === "--apply") apply = true;
		else if (flag === "--pr" && value?.match(/^[1-9]\d*$/u))
			only = Number(value);
		else if (flag === "--max" && value?.match(/^[1-9]\d*$/u))
			maxLayers = Number(value);
		else if (flag === "--repo" && value?.match(/^[\w.-]+\/[\w.-]+$/u))
			repo = value;
		else
			throw new Error(
				"Usage: node scripts/dev/land-stacks.mts [--pr=N] [--max=N] [--repo=owner/name] [--apply]",
			);
	}
	return { apply, only, maxLayers, repo };
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	const { repo, ...options } = parseArgs(process.argv.slice(2));
	const run: Run = (command, ...args) =>
		execFileSync(command, args, {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			maxBuffer: 256 * 1024 * 1024,
		});
	for (const line of land(github(run, repo), options)) console.log(line);
}
