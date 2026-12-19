import { workflowDocument } from "../lib/workflow-job-steps.mts";
import { asList, asObject, asText, type JsonValue } from "./attestation.mts";
import {
	type ContextLookup,
	type ExprValue,
	evaluateExpression,
	truthy,
} from "./attested-jobs.mts";

export type JobResult = "success" | "failure" | "cancelled" | "skipped";

export type WorkflowNode = Readonly<{
	needs: readonly string[];
	condition: string | undefined;
	job: Readonly<Record<string, JsonValue>>;
}>;

export type NeedsGraph = ReadonlyMap<string, WorkflowNode>;

const STATUS_CALL = /\b(?:always|success|failure|cancelled)\s*\(\s*\)/iu;
const OPTS_OUT_OF_PROPAGATION = /\balways\s*\(\s*\)|!\s*cancelled\s*\(\s*\)/iu;

function needsOf(value: JsonValue | undefined): readonly string[] {
	const single = asText(value);
	if (single !== undefined) return [single];
	return (asList(value) ?? []).map((entry) => asText(entry) ?? "");
}

function conditionOf(value: JsonValue | undefined): string | undefined {
	if (value === undefined || value === null) return undefined;
	const text = asText(value) ?? JSON.stringify(value);
	const embedded = /^\s*\$\{\{([\s\S]*)\}\}\s*$/u.exec(text);
	return (embedded?.[1] ?? text).trim();
}

export function needsGraphFromDocument(
	document: Readonly<Record<string, JsonValue>>,
): NeedsGraph {
	const jobs = asObject(document.jobs) ?? {};
	return new Map(
		Object.entries(jobs).map(([id, entry]) => {
			const job = asObject(entry) ?? {};
			return [
				id,
				{ needs: needsOf(job.needs), condition: conditionOf(job.if), job },
			];
		}),
	);
}

export function needsGraph(workflowText: string): NeedsGraph {
	return needsGraphFromDocument(workflowDocument(workflowText));
}

export function ancestorsOf(
	graph: NeedsGraph,
	id: string,
): ReadonlySet<string> {
	const found = new Set<string>();
	const visit = (job: string): void => {
		for (const need of graph.get(job)?.needs ?? []) {
			if (found.has(need)) continue;
			found.add(need);
			visit(need);
		}
	};
	visit(id);
	return found;
}

export function optsOutOfPropagation(condition: string | undefined): boolean {
	return OPTS_OUT_OF_PROPAGATION.test(condition ?? "");
}

export function skippableJobs(graph: NeedsGraph): ReadonlySet<string> {
	const skippable = new Set<string>();
	for (const id of graph.keys()) {
		const node = graph.get(id);
		if (
			node?.condition !== undefined ||
			[...ancestorsOf(graph, id)].some(
				(ancestor) => graph.get(ancestor)?.condition !== undefined,
			)
		)
			skippable.add(id);
	}
	return skippable;
}

export type JobOutcome = Readonly<{
	result: "success" | "failure" | "cancelled";
	outputs?: Readonly<Record<string, string>>;
}>;

export type Settled = Readonly<{
	result: JobResult;
	outputs: Readonly<Record<string, string>>;
}>;

export type RunScenario = Readonly<{
	runCancelled: boolean;
	context: (path: string) => ExprValue;
	outcome: (id: string, settled: ReadonlyMap<string, Settled>) => JobOutcome;
}>;

export function topologicalOrder(graph: NeedsGraph): readonly string[] {
	const order: string[] = [];
	const placed = new Set<string>();
	while (placed.size < graph.size) {
		const ready = [...graph.entries()].filter(
			([id, node]) =>
				!placed.has(id) && node.needs.every((need) => placed.has(need)),
		);
		if (ready.length === 0)
			throw new Error(`needs graph has a cycle or an unknown job`);
		for (const [id] of ready) {
			placed.add(id);
			order.push(id);
		}
	}
	return order;
}

export function needsLookup(
	settled: ReadonlyMap<string, Settled>,
	context: (path: string) => ExprValue,
): ContextLookup {
	return (path) => {
		const need =
			/^needs\.([A-Za-z0-9_-]+)\.(result|outputs\.([A-Za-z0-9_-]+))$/u.exec(
				path,
			);
		if (need) {
			const job = settled.get(need[1] ?? "");
			if (job === undefined)
				throw new Error(`${path} names a job that has not finished`);
			return need[3] === undefined ? job.result : (job.outputs[need[3]] ?? "");
		}
		return context(path);
	};
}

export function settleRun(
	graph: NeedsGraph,
	scenario: RunScenario,
): ReadonlyMap<string, Settled> {
	const settled = new Map<string, Settled>();
	for (const id of topologicalOrder(graph)) {
		const node = graph.get(id);
		if (node === undefined) continue;
		const ancestors = [...ancestorsOf(graph, id)].map(
			(ancestor) => settled.get(ancestor)?.result,
		);
		const status = new Map([
			["always", true],
			["cancelled", scenario.runCancelled],
			[
				"success",
				(node.needs.length === 0 || !scenario.runCancelled) &&
					ancestors.every((result) => result === "success"),
			],
			["failure", ancestors.some((result) => result === "failure")],
		]);
		const condition = node.condition ?? "success()";
		const source = STATUS_CALL.test(condition)
			? condition
			: `success() && (${condition})`;
		const runs = truthy(
			evaluateExpression(
				source,
				needsLookup(settled, scenario.context),
				status,
			),
		);
		if (!runs) {
			settled.set(id, { result: "skipped", outputs: {} });
			continue;
		}
		if (scenario.runCancelled && !/\balways\s*\(\s*\)/iu.test(condition)) {
			settled.set(id, { result: "cancelled", outputs: {} });
			continue;
		}
		const outcome = scenario.outcome(id, settled);
		settled.set(id, {
			result: outcome.result,
			outputs: outcome.result === "success" ? (outcome.outputs ?? {}) : {},
		});
	}
	return settled;
}
