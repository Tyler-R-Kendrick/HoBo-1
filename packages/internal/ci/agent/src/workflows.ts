import {
	isAlias,
	isMap,
	isScalar,
	isSeq,
	type ParsedNode,
	parseDocument,
} from "yaml";
import { z } from "zod";
import { parseRepository } from "./_generated/cue/agent/parse.js";

const controls = {
	permissions: z
		.union([
			z.enum(["write-all", "read-all"]),
			z.record(z.string(), z.string()),
		])
		.optional(),
	concurrency: z.json().optional(),
};
const Job = z.object({
	...controls,
	uses: z.string().optional(),
	"timeout-minutes": z.union([z.number(), z.string()]).optional(),
	strategy: z
		.object({
			matrix: z.union([z.string(), z.record(z.string(), z.json())]).optional(),
		})
		.optional(),
	steps: z
		.array(
			z.object({
				uses: z.string().optional(),
				run: z.string().optional(),
				with: z.object({ cache: z.json().optional() }).optional(),
			}),
		)
		.optional(),
});
const Workflow = z.object({
	...controls,
	on: z.union([
		z.string(),
		z.array(z.string()),
		z.record(z.string(), z.json()),
	]),
	jobs: z.record(z.string(), Job),
});

const priority = [
	"privileged-trigger",
	"broad-permissions",
	"implicit-permissions",
	"mutable-reference",
	"missing-timeout",
	"duplicate-matrix",
	"uncached-install",
	"missing-concurrency",
] as const;
type Problem = (typeof priority)[number];

function safeSegment(segment: string) {
	return (
		/^\.?[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(segment) && !segment.endsWith(".")
	);
}

function mutable(ref: string | undefined) {
	if (ref === undefined) return false;
	if (ref.startsWith("$/")) {
		const prefix = "$/.github/actions/";
		return !ref.startsWith(prefix) || !safeSegment(ref.slice(prefix.length));
	}
	if (ref.startsWith("./")) return !ref.slice(2).split("/").every(safeSegment);
	if (ref.startsWith("docker://")) return !/@sha256:[0-9a-f]{64}$/i.test(ref);
	if (!/@[0-9a-f]{40}$/i.test(ref)) return true;
	const path = ref.slice(0, ref.lastIndexOf("@")).split("/");
	return path.length < 2 || !path.every(safeSegment);
}

function duplicateAxes(job: z.infer<typeof Job>) {
	return Object.values(job.strategy?.matrix ?? {}).some(
		(axis) =>
			Array.isArray(axis) &&
			new Set(axis.map((item) => JSON.stringify(item))).size < axis.length,
	);
}

function inspectJob(
	workflow: z.infer<typeof Workflow>,
	job: z.infer<typeof Job>,
) {
	const problems = new Set<Problem>();
	const permissions = job.permissions ?? workflow.permissions;
	if (permissions === undefined) problems.add("implicit-permissions");
	else if (
		permissions === "write-all" ||
		Object.values(permissions).filter((value) => value === "write").length > 1
	)
		problems.add("broad-permissions");
	const trigger = workflow.on;
	if (
		trigger === "pull_request_target" ||
		(Array.isArray(trigger)
			? trigger.includes("pull_request_target")
			: Object.keys(trigger).includes("pull_request_target"))
	)
		problems.add("privileged-trigger");
	if (!workflow.concurrency && !job.concurrency)
		problems.add("missing-concurrency");
	if (duplicateAxes(job)) problems.add("duplicate-matrix");
	if (mutable(job.uses)) problems.add("mutable-reference");
	if (!job.uses) {
		if (!job["timeout-minutes"]) problems.add("missing-timeout");
		let cache = false;
		let install = false;
		for (const step of Array.isArray(job.steps) ? job.steps : []) {
			const { uses, run, with: options } = step;
			if (mutable(uses)) problems.add("mutable-reference");
			if (uses && (uses.startsWith("actions/cache@") || options?.cache))
				cache = true;
			if (run && /\b(?:pnpm|npm|yarn|bun)\s+(?:ci|install|i)\b/.test(run))
				install = true;
		}
		if (install && !cache) problems.add("uncached-install");
	}
	return priority.filter((p) => problems.has(p));
}

type Expansion = { nodes: number; bytes: number; depth: number };

function checkExpansion(root: ParsedNode | null) {
	const anchors = new Map<string, Expansion>();
	let aliases = 0;
	function measure(node: ParsedNode | null, depth: number): Expansion {
		if (depth > 64) throw new Error("workflow too deep");
		if (isAlias(node)) {
			const target = anchors.get(node.source);
			aliases++;
			if (!target || aliases > 256)
				throw new Error("unresolved or excessive aliases");
			return target;
		}
		const budget = {
			nodes: 1,
			bytes: isScalar(node) ? Buffer.byteLength(node.source) : 0,
			depth: 1,
		};
		function include(child: ParsedNode | null) {
			const cost = measure(child, depth + 1);
			budget.nodes += cost.nodes;
			budget.bytes += cost.bytes;
			budget.depth = Math.max(budget.depth, 1 + cost.depth);
			if (budget.nodes > 32768 || budget.bytes > 1048576 || budget.depth > 64)
				throw new Error("workflow expansion too large");
		}
		if (isMap(node)) {
			for (const { key, value } of node.items) {
				if (!isScalar(key)) throw new Error("complex workflow key");
				include(key);
				include(value);
			}
		} else if (isSeq(node)) {
			for (const child of node.items) include(child);
		}
		if (node?.anchor) {
			if (anchors.has(node.anchor))
				throw new Error("ambiguous workflow anchor");
			anchors.set(node.anchor, budget);
		}
		return budget;
	}
	measure(root, 1);
}

export function inspectWorkflow(source: string) {
	if (Buffer.byteLength(source) > 512 * 1024)
		return { status: "too-large" } as const;
	try {
		const document = parseDocument(source, { schema: "core" });
		if (document.errors.length || document.warnings.length)
			return { status: "invalid" } as const;
		checkExpansion(document.contents);
		const workflow = Workflow.parse(document.toJS({ maxAliasCount: 100 }));
		const jobs = Object.entries(workflow.jobs);
		if (
			!jobs.length ||
			!workflow.on ||
			jobs.some(([, job]) => !job.uses && !Array.isArray(job.steps))
		)
			return { status: "invalid" } as const;
		const recommendations = jobs.flatMap(([name, value]) =>
			inspectJob(workflow, value).map((problem) => ({
				job: name,
				problem,
			})),
		);
		recommendations.sort(
			(a, b) => priority.indexOf(a.problem) - priority.indexOf(b.problem),
		);
		return { status: "analyzed", recommendations } as const;
	} catch {
		return { status: "invalid" } as const;
	}
}

export interface JobSample {
	runId: number;
	startedMs: number;
	attempt: number;
	runner: string;
	route: string;
	available: boolean;
	fallback: boolean;
	cache: "warm" | "cold" | "unknown";
	conclusion: "success" | "infrastructure" | "failure" | "flaky" | "cancelled";
	queueMs: number | null;
	durationMs: number | null;
	costMicros: number | null;
}

export interface JobWindow {
	startMs: number;
	endMs: number;
	samples: readonly JobSample[];
}

function percentiles(values: (number | null)[]) {
	const sorted = values
		.filter((n): n is number => n !== null && Number.isFinite(n) && n >= 0)
		.sort((a, b) => a - b);
	const at = (p: number) => sorted[Math.ceil(p * sorted.length) - 1] ?? null;
	return { count: sorted.length, p50: at(0.5), p95: at(0.95) };
}

function summarize(repository: string, runs: readonly JobSample[]) {
	const count = (conclusion: JobSample["conclusion"]) =>
		runs.filter((r) => r.conclusion === conclusion).length;
	const successful = runs.filter((r) => r.conclusion === "success");
	const completed = runs.filter((r) => r.conclusion !== "cancelled");
	return {
		samples: runs.length,
		cancelled: count("cancelled"),
		failures: count("failure"),
		infrastructure: count("infrastructure"),
		flaky: count("flaky"),
		retries: runs.filter((r) => r.attempt > 1).length,
		unavailable: runs.filter((r) => !r.available).length,
		commercialFallback: runs.filter((r) => r.fallback).length,
		runtime: percentiles(successful.map((r) => r.durationMs)),
		queue: percentiles(completed.map((r) => r.queueMs)),
		cost: percentiles(completed.map((r) => r.costMicros)),
		links: runs.map(
			(r) =>
				`https://github.com/${repository}/actions/runs/${r.runId}/attempts/${r.attempt}`,
		),
	};
}

export function compareJobHistory(
	repository: string,
	before: JobWindow,
	after: JobWindow,
) {
	parseRepository(repository);
	const seen = new Set<string>();
	const cohorts = new Map<
		string,
		{ baseline: JobSample[]; current: JobSample[] }
	>();
	for (const [window, key] of [
		[before, "baseline"],
		[after, "current"],
	] as const) {
		for (const sample of window.samples) {
			const { runner, route, fallback, cache, runId, attempt, startedMs } =
				sample;
			const runKey = JSON.stringify([runId, attempt]);
			if (
				!Number.isSafeInteger(runId) ||
				runId < 1 ||
				!Number.isSafeInteger(attempt) ||
				attempt < 1 ||
				seen.has(runKey) ||
				!(startedMs >= window.startMs && startedMs < window.endMs)
			)
				throw new Error("Invalid, duplicate or out-of-window workflow attempt");
			seen.add(runKey);
			const id = JSON.stringify([runner, route, fallback, cache]);
			const group = cohorts.get(id) ?? { baseline: [], current: [] };
			group[key].push(sample);
			cohorts.set(id, group);
		}
	}
	const width = before.endMs - before.startMs;
	const aligned =
		width > 0 &&
		Number.isFinite(width) &&
		before.endMs <= after.startMs &&
		width === after.endMs - after.startMs;
	return {
		baseline: [before.startMs, before.endMs],
		current: [after.startMs, after.endMs],
		cohorts: Array.from(cohorts.values(), (group) => {
			const sample = group.baseline[0] ?? group.current[0];
			if (!sample) throw new Error("empty cohort");
			const { runner, route, fallback, cache } = sample;
			const baseline = summarize(repository, group.baseline);
			const current = summarize(repository, group.current);
			const uncertainty = !aligned
				? "unmatched-windows"
				: !runner || !route || cache === "unknown"
					? "missing-routing"
					: !baseline.samples || !current.samples
						? "unmatched-runner"
						: Math.min(baseline.runtime.count, current.runtime.count) < 20
							? "small-sample"
							: "descriptive";
			return { runner, route, fallback, cache, baseline, current, uncertainty };
		}),
	};
}
