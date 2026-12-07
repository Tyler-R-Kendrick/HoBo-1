import { workflowDocument } from "../lib/workflow-job-steps.mts";
import {
	asList,
	asNumber,
	asObject,
	asText,
	type JsonValue,
	parseJson,
} from "./attestation.mts";
import {
	JOB_MATCHERS,
	type JobMatcher,
	pickJob,
	type QueuedJob,
} from "./pool-routing.mts";

export type ExpressionValue = JsonValue;

type Token =
	| { readonly kind: "string"; readonly value: string }
	| { readonly kind: "number"; readonly value: number }
	| { readonly kind: "word"; readonly value: string }
	| { readonly kind: "property"; readonly value: string }
	| { readonly kind: "op"; readonly value: string };

const OPERATORS = [
	"==",
	"!=",
	"&&",
	"||",
	"<=",
	">=",
	"!",
	"(",
	")",
	",",
	"<",
	">",
	"[",
	"]",
];

function tokenize(source: string): Token[] {
	const tokens: Token[] = [];
	let at = 0;
	while (at < source.length) {
		const rest = source.slice(at);
		const space = /^\s+/u.exec(rest);
		if (space) {
			at += space[0].length;
			continue;
		}
		if (rest[0] === "'") {
			let value = "";
			let end = 1;
			for (;;) {
				if (end >= rest.length)
					throw new Error(`unterminated string in ${source}`);
				if (rest[end] === "'") {
					if (rest[end + 1] === "'") {
						value += "'";
						end += 2;
						continue;
					}
					break;
				}
				value += rest[end];
				end += 1;
			}
			tokens.push({ kind: "string", value });
			at += end + 1;
			continue;
		}
		const operator = OPERATORS.find((candidate) => rest.startsWith(candidate));
		if (operator) {
			tokens.push({ kind: "op", value: operator });
			at += operator.length;
			continue;
		}
		const number = /^-?\d+(\.\d+)?/u.exec(rest);
		if (number) {
			tokens.push({ kind: "number", value: Number(number[0]) });
			at += number[0].length;
			continue;
		}
		const word = /^[A-Za-z_][\w-]*(\.(\*|[A-Za-z_][\w-]*))*/u.exec(rest);
		if (word) {
			tokens.push({ kind: "word", value: word[0] });
			at += word[0].length;
			continue;
		}
		const property = /^\.([A-Za-z_][\w-]*)/u.exec(rest);
		if (property) {
			tokens.push({ kind: "property", value: property[1] ?? "" });
			at += property[0].length;
			continue;
		}
		throw new Error(`cannot read ${rest.slice(0, 20)} in ${source}`);
	}
	return tokens;
}

export type Expression =
	| { readonly kind: "literal"; readonly value: ExpressionValue }
	| { readonly kind: "context"; readonly path: string }
	| { readonly kind: "not"; readonly operand: Expression }
	| {
			readonly kind: "binary";
			readonly op: string;
			readonly left: Expression;
			readonly right: Expression;
	  }
	| {
			readonly kind: "call";
			readonly name: string;
			readonly args: readonly Expression[];
	  }
	| {
			readonly kind: "index";
			readonly target: Expression;
			readonly key: Expression;
	  };

export function parseExpression(source: string): Expression {
	const tokens = tokenize(source);
	let at = 0;
	const peek = () => tokens[at];
	const take = (value?: string): Token => {
		const token = tokens[at];
		if (!token || (value !== undefined && token.value !== value))
			throw new Error(`expected ${value ?? "a token"} in ${source}`);
		at += 1;
		return token;
	};
	const binary =
		(next: () => Expression, ops: readonly string[]) => (): Expression => {
			let left = next();
			for (;;) {
				const token = peek();
				if (token?.kind !== "op" || !ops.includes(String(token.value)))
					return left;
				at += 1;
				left = { kind: "binary", op: String(token.value), left, right: next() };
			}
		};
	const primary = (): Expression => {
		const token = take();
		let node: Expression;
		if (token.kind === "string" || token.kind === "number")
			node = { kind: "literal", value: token.value };
		else if (token.kind === "op" && token.value === "(") {
			node = or();
			take(")");
		} else if (token.kind === "op" && token.value === "!")
			return { kind: "not", operand: primary() };
		else if (token.kind === "word") {
			if (token.value === "true" || token.value === "false")
				node = { kind: "literal", value: token.value === "true" };
			else if (token.value === "null") node = { kind: "literal", value: null };
			else if (peek()?.value === "(") {
				take("(");
				const args: Expression[] = [];
				while (peek()?.value !== ")") {
					args.push(or());
					if (peek()?.value === ",") take(",");
				}
				take(")");
				node = { kind: "call", name: token.value.toLowerCase(), args };
			} else node = { kind: "context", path: token.value };
		} else throw new Error(`unexpected ${String(token.value)} in ${source}`);
		for (;;) {
			const next = peek();
			if (next?.kind === "property") {
				take();
				node = {
					kind: "index",
					target: node,
					key: { kind: "literal", value: next.value },
				};
			} else if (next?.kind === "op" && next.value === "[") {
				take("[");
				const key = or();
				take("]");
				node = { kind: "index", target: node, key };
			} else return node;
		}
	};
	const comparison = binary(primary, ["==", "!=", "<", ">", "<=", ">="]);
	const and = binary(comparison, ["&&"]);
	const or = binary(and, ["||"]);
	const tree = or();
	if (at !== tokens.length) throw new Error(`trailing tokens in ${source}`);
	return tree;
}

function truthy(value: ExpressionValue | undefined): boolean {
	return !(
		value === undefined ||
		value === null ||
		value === false ||
		value === "" ||
		value === 0
	);
}

function loose(value: ExpressionValue | undefined): string {
	const text = asText(value);
	if (text !== undefined) return text.toLowerCase();
	return JSON.stringify(value ?? null);
}

export function evaluate(
	node: Expression,
	read: (path: string) => ExpressionValue | undefined,
): ExpressionValue | undefined {
	switch (node.kind) {
		case "literal":
			return node.value;
		case "context":
			return read(node.path);
		case "not":
			return !truthy(evaluate(node.operand, read));
		case "index": {
			const target = evaluate(node.target, read);
			const key = evaluate(node.key, read);
			const position = asNumber(key);
			if (position !== undefined) return asList(target)?.[position];
			const property = asText(key);
			return property === undefined ? undefined : asObject(target)?.[property];
		}
		case "binary": {
			const left = evaluate(node.left, read);
			if (node.op === "&&")
				return truthy(left) ? evaluate(node.right, read) : left;
			if (node.op === "||")
				return truthy(left) ? left : evaluate(node.right, read);
			const right = evaluate(node.right, read);
			if (node.op === "==") return loose(left) === loose(right);
			if (node.op === "!=") return loose(left) !== loose(right);
			const a = Number(left);
			const b = Number(right);
			return node.op === "<"
				? a < b
				: node.op === ">"
					? a > b
					: node.op === "<="
						? a <= b
						: a >= b;
		}
		case "call": {
			const args = node.args.map((arg) => evaluate(arg, read));
			const [first, second] = args;
			switch (node.name) {
				case "fromjson":
					return parseJson(asText(first) ?? "null");
				case "tojson":
					return JSON.stringify(first);
				case "contains":
					return Array.isArray(first)
						? first.some((item) => loose(item) === loose(second))
						: String(first ?? "")
								.toLowerCase()
								.includes(String(second ?? "").toLowerCase());
				case "startswith":
					return String(first ?? "")
						.toLowerCase()
						.startsWith(String(second ?? "").toLowerCase());
				case "endswith":
					return String(first ?? "")
						.toLowerCase()
						.endsWith(String(second ?? "").toLowerCase());
				case "format":
					return String(first ?? "").replace(
						/\{(\d+)\}/gu,
						(_, index: string) => String(args[Number(index) + 1] ?? ""),
					);
				case "always":
				case "success":
					return true;
				case "cancelled":
				case "failure":
					return false;
				default:
					throw new Error(`unsupported function ${node.name}`);
			}
		}
	}
}

export function contextPaths(node: Expression): string[] {
	switch (node.kind) {
		case "literal":
			return [];
		case "context":
			return [node.path];
		case "not":
			return contextPaths(node.operand);
		case "index":
			return [...contextPaths(node.target), ...contextPaths(node.key)];
		case "binary":
			return [...contextPaths(node.left), ...contextPaths(node.right)];
		case "call":
			return node.args.flatMap(contextPaths);
	}
}

const WRAPPED = /\$\{\{([\s\S]*?)\}\}/gu;

type Template = Readonly<{
	text: string;
	expressions: readonly Expression[];
}>;

function templateParts(value: string): Template {
	const expressions: Expression[] = [];
	const text = value.replace(WRAPPED, (_, inner: string) => {
		expressions.push(parseExpression(inner));
		return `\uE000${expressions.length - 1}\uE000`;
	});
	return { text, expressions } satisfies Template;
}

type JobStep = Readonly<{
	id: string | undefined;
	ifSource: string | undefined;
}>;

export type MergeGroupJob = Readonly<{
	workflow: string;
	id: string;
	name: string;
	ifSource: string | undefined;
	runsOn: readonly string[];
	runsOnIsList: boolean;
	outputs: ReadonlyMap<string, string>;
	needs: readonly string[];
	steps: readonly JobStep[];
}>;

function scalarText(value: JsonValue | undefined): string | undefined {
	return value === undefined || value === null
		? undefined
		: (asText(value) ?? JSON.stringify(value));
}

function runsOnTemplates(value: JsonValue | undefined): readonly string[] {
	const list = asList(value) ?? asList(asObject(value)?.labels);
	if (list) return list.flatMap((label) => scalarText(label) ?? []);
	const single = scalarText(value);
	return single === undefined ? [] : [single];
}

export function workflowJobs(
	workflow: string,
	text: string,
): readonly MergeGroupJob[] {
	const jobs = asObject(workflowDocument(text).jobs) ?? {};
	return Object.entries(jobs).map(([id, value]) => {
		const job = asObject(value) ?? {};
		const needs = job.needs;
		return {
			workflow,
			id,
			name: (asText(job.name) ?? id).replace(WRAPPED, "").trim(),
			ifSource: scalarText(job.if),
			runsOn: runsOnTemplates(job["runs-on"]),
			runsOnIsList: asText(job["runs-on"]) === undefined,
			outputs: new Map(
				Object.entries(asObject(job.outputs) ?? {}).flatMap(([key, entry]) => {
					const output = scalarText(entry);
					return output === undefined ? [] : [[key, output] as const];
				}),
			),
			needs: (asList(needs) ?? (needs === undefined ? [] : [needs])).flatMap(
				(entry) => scalarText(entry) ?? [],
			),
			steps: (asList(job.steps) ?? []).map((entry) => {
				const step = asObject(entry) ?? {};
				return { id: asText(step.id), ifSource: scalarText(step.if) };
			}),
		};
	});
}

export function triggersOn(text: string, event: string): boolean {
	const on = workflowDocument(text).on;
	const single = asText(on);
	if (single !== undefined) return single === event;
	const list = asList(on);
	if (list) return list.some((entry) => asText(entry) === event);
	return asObject(on)?.[event] !== undefined;
}

export type Scenario = Readonly<{
	github: Readonly<Record<string, ExpressionValue>>;
	labels: readonly string[];
	outputs?: Readonly<Record<string, readonly ExpressionValue[]>>;
	jobResults: readonly string[];
	opaque: readonly ExpressionValue[];
}>;

export const MAX_ASSIGNMENTS = 500_000;

function domainFor(
	path: string,
	scenario: Scenario,
	labelPaths: ReadonlySet<string>,
): readonly ExpressionValue[] {
	if (path in scenario.github) return [scenario.github[path] ?? null];
	const output = scenario.outputs?.[path];
	if (output !== undefined) return output;
	if (path.startsWith("github.event.") || path.startsWith("inputs."))
		return [null];
	if (/^needs\.[\w-]+\.result$/u.test(path)) return scenario.jobResults;
	if (labelPaths.has(path)) return scenario.labels;
	return scenario.opaque;
}

function* assignments(
	paths: readonly string[],
	scenario: Scenario,
	labelPaths: ReadonlySet<string>,
): Generator<ReadonlyMap<string, ExpressionValue>> {
	const unique = [...new Set(paths)];
	const domains = unique.map((path) => domainFor(path, scenario, labelPaths));
	const size = domains.reduce(
		(product, domain) => product * Math.max(domain.length, 1),
		1,
	);
	if (size > MAX_ASSIGNMENTS)
		throw new Error(`${size} context assignments for ${unique.join(", ")}`);
	const indexes = unique.map(() => 0);
	for (;;) {
		yield new Map(
			unique.map((path, index) => [
				path,
				domains[index]?.[indexes[index] ?? 0] ?? "",
			]),
		);
		let carry = unique.length - 1;
		while (carry >= 0) {
			indexes[carry] = (indexes[carry] ?? 0) + 1;
			if ((indexes[carry] ?? 0) < (domains[carry]?.length ?? 1)) break;
			indexes[carry] = 0;
			carry -= 1;
		}
		if (carry < 0) return;
	}
}

function stepNeverRuns(
	ifSource: string | undefined,
	scenario: Scenario,
): boolean {
	if (ifSource === undefined) return false;
	const condition = parseExpression(conditionSource(ifSource));
	for (const values of assignments(
		contextPaths(condition),
		scenario,
		new Set(),
	))
		if (truthy(evaluate(condition, (path) => values.get(path)))) return false;
	return true;
}

function mapContexts(
	node: Expression,
	replace: (path: string) => Expression,
): Expression {
	const again = (child: Expression) => mapContexts(child, replace);
	switch (node.kind) {
		case "context":
			return replace(node.path);
		case "literal":
			return node;
		case "not":
			return { kind: "not", operand: again(node.operand) };
		case "index":
			return {
				kind: "index",
				target: again(node.target),
				key: again(node.key),
			};
		case "binary":
			return {
				kind: "binary",
				op: node.op,
				left: again(node.left),
				right: again(node.right),
			};
		case "call":
			return { kind: "call", name: node.name, args: node.args.map(again) };
	}
}

function scopeSteps(
	producer: MergeGroupJob,
	node: Expression,
	scenario: Scenario,
): Expression {
	return mapContexts(node, (path) => {
		const step = /^steps\.([\w-]+)\.outputs\.[\w-]+$/u.exec(path)?.[1];
		if (step === undefined) return { kind: "context", path };
		const declared = producer.steps.find((candidate) => candidate.id === step);
		if (declared && stepNeverRuns(declared.ifSource, scenario))
			return { kind: "literal", value: "" };
		return { kind: "context", path: `needs.${producer.id}.${path}` };
	});
}

function resolveOutputs(
	job: MergeGroupJob,
	jobs: ReadonlyMap<string, MergeGroupJob>,
	path: string,
	scenario: Scenario,
): Expression | undefined {
	const match = /^needs\.([\w-]+)\.outputs\.([\w-]+)$/u.exec(path);
	if (!match) return undefined;
	const [, needed, output] = match;
	if (!job.needs.includes(needed ?? "")) return undefined;
	const producer = jobs.get(needed ?? "");
	const source = producer?.outputs.get(output ?? "");
	if (producer === undefined || source === undefined) return undefined;
	const { text, expressions } = templateParts(source);
	const [only] = expressions;
	return text === "\uE0000\uE000" && only
		? scopeSteps(producer, only, scenario)
		: undefined;
}

function expandNeeds(
	job: MergeGroupJob,
	jobs: ReadonlyMap<string, MergeGroupJob>,
	node: Expression,
	scenario: Scenario,
): Expression {
	return mapContexts(
		node,
		(path) =>
			resolveOutputs(job, jobs, path, scenario) ?? { kind: "context", path },
	);
}

function labelValues(
	job: MergeGroupJob,
	render: (template: string) => string,
): readonly string[] {
	const rendered = job.runsOn.map(render);
	const [only] = rendered;
	if (job.runsOnIsList || only === undefined) return rendered;
	try {
		const parsed = asList(parseJson(only));
		if (parsed) return parsed.flatMap((label) => scalarText(label) ?? []);
	} catch {}
	return rendered;
}

function conditionSource(source: string): string {
	return /^\s*\$\{\{([\s\S]*)\}\}\s*$/u.exec(source)?.[1] ?? source;
}

export type LabelOutcome = Readonly<{
	runs: boolean;
	labels: readonly string[];
}>;

function withSkippedNeeds(
	job: MergeGroupJob,
	jobs: ReadonlyMap<string, MergeGroupJob>,
	scenario: Scenario,
): Scenario {
	const skipped = job.needs.filter((id) => {
		const needed = jobs.get(id);
		if (needed === undefined) return false;
		const condition =
			needed.ifSource === undefined
				? undefined
				: parseExpression(conditionSource(needed.ifSource));
		const unmodelled = (condition ? contextPaths(condition) : []).some(
			(path) => path.startsWith("github.event.") || path.startsWith("inputs."),
		);
		return !unmodelled && jobOutcomes(needed, jobs, scenario).length === 0;
	});
	if (skipped.length === 0) return scenario;
	return {
		...scenario,
		outputs: {
			...scenario.outputs,
			...Object.fromEntries(
				skipped.map((id) => [`needs.${id}.result`, ["skipped"]]),
			),
		},
	};
}

export function jobOutcomes(
	job: MergeGroupJob,
	jobs: ReadonlyMap<string, MergeGroupJob>,
	given: Scenario,
): readonly LabelOutcome[] {
	const scenario = withSkippedNeeds(job, jobs, given);
	const condition =
		job.ifSource === undefined
			? undefined
			: expandNeeds(
					job,
					jobs,
					parseExpression(conditionSource(job.ifSource)),
					scenario,
				);
	const runsOnExpressions = job.runsOn.flatMap((template) =>
		templateParts(template).expressions.map((expression) =>
			expandNeeds(job, jobs, expression, scenario),
		),
	);
	const labelPaths = new Set(runsOnExpressions.flatMap(contextPaths));
	const paths = [...(condition ? contextPaths(condition) : []), ...labelPaths];
	const outcomes: LabelOutcome[] = [];
	for (const values of assignments(paths, scenario, labelPaths)) {
		const read = (path: string) => values.get(path);
		const runs =
			condition === undefined ? true : truthy(evaluate(condition, read));
		if (!runs) continue;
		const render = (template: string) => {
			const { text, expressions } = templateParts(template);
			return text.replace(/\uE000(\d+)\uE000/gu, (_, index: string) => {
				const expression = expressions[Number(index)];
				const value = expression
					? evaluate(expandNeeds(job, jobs, expression, scenario), read)
					: "";
				return scalarText(value) ?? "";
			});
		};
		outcomes.push({
			runs,
			labels: labelValues(job, render).filter(Boolean),
		});
	}
	return outcomes;
}

export type Capture = Readonly<{
	workflow: string;
	job: string;
	name: string;
	labels: readonly string[];
	runner: string;
}>;

export function mergeGroupJobLabels(
	workflow: string,
	text: string,
	scenario: Scenario,
): readonly Readonly<{ job: MergeGroupJob; labels: readonly string[] }>[] {
	const jobs = workflowJobs(workflow, text);
	const byId = new Map(jobs.map((job) => [job.id, job]));
	return jobs.flatMap((job) => {
		const seen = new Set<string>();
		return jobOutcomes(job, byId, scenario).flatMap(({ labels }) => {
			const key = labels.join(",");
			if (seen.has(key)) return [];
			seen.add(key);
			return [{ job, labels }];
		});
	});
}

export function boxCaptures(
	queued: readonly Readonly<{
		job: MergeGroupJob;
		labels: readonly string[];
	}>[],
	matcher: JobMatcher = JOB_MATCHERS.local,
	event = "merge_group",
	nowMs = 0,
): readonly Capture[] {
	const asQueued: QueuedJob[] = queued.map(({ job, labels }) => ({
		id: `${job.workflow}:${job.id}`,
		name: job.name,
		labels,
		createdAtMs: nowMs - 3_600_000,
		event,
	}));
	const captures: Capture[] = [];
	const remaining = [...asQueued];
	let runnerNumber = 1796618872;
	for (;;) {
		const picked = pickJob(remaining, matcher, nowMs);
		if (!picked) return captures;
		const runner = `hobo-local-${runnerNumber++}`;
		const runnerLabels = new Set(picked.labels);
		for (const candidate of remaining) {
			if (!candidate.labels.every((label) => runnerLabels.has(label))) continue;
			const source = queued[asQueued.indexOf(candidate)];
			if (source)
				captures.push({
					workflow: source.job.workflow,
					job: source.job.id,
					name: source.job.name,
					labels: candidate.labels,
					runner,
				});
		}
		remaining.splice(remaining.indexOf(picked), 1);
	}
}
