import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { REQUIRED_CHECK_GATES } from "../../../../scripts/checks/lint-actions.ts";
import type { ExprValue } from "../../../../scripts/ci/attested-jobs.mts";
import {
	ancestorsOf,
	type JobOutcome,
	type NeedsGraph,
	needsGraph,
	needsLookup,
	type Settled,
	settleRun,
} from "../../../../scripts/ci/job-results.mts";
import { evaluateExpression, truthy } from "../../../../scripts/ci/attested-jobs.mts";

const repo = fileURLToPath(new URL("../../../../", import.meta.url));
const workflows = join(repo, ".github/workflows");
const negativeControl = join(
	repo,
	"scripts/test/fixtures/skip-propagation-hobo-ci.yml",
);

type Event = "stackPr" | "mainPr" | "mergeGroup" | "push";
type Probe = "failure" | "stop" | "retryHere" | "retryElsewhere";

type Scenario = Readonly<{
	event: Event;
	below: boolean;
	stackTop: JobOutcome["result"];
	attempt: 1 | 2;
	groups: boolean;
	reported: boolean;
	runCancelled: boolean;
	failed: ReadonlySet<string>;
	validationProbe: Probe;
	directProbe: Exclude<Probe, "retryHere">;
}>;

const PRIMARY = ["relay-validate", "validate"];
const SPLIT = ["relay-validate-parts", "validate-parts"];
const RUNNERS = [...PRIMARY, ...SPLIT, "validate-direct", "validate-retry"];

function subsets<T>(items: readonly T[]): T[][] {
	return items.reduce<T[][]>(
		(all, item) => [...all, ...all.map((subset) => [...subset, item])],
		[[]],
	);
}

function* scenarios(): Generator<Scenario> {
	for (const event of ["stackPr", "mainPr", "mergeGroup", "push"] as const)
		for (const below of event === "stackPr" ? [false, true] : [false])
			for (const stackTop of ["success", "failure", "cancelled"] as const)
			for (const attempt of [1, 2] as const)
				for (const groups of [false, true])
					for (const reported of groups ? [false] : [false, true])
					for (const runCancelled of [false, true])
						for (const failed of subsets(RUNNERS))
							for (const validationProbe of [
								"failure",
								"stop",
								"retryHere",
								"retryElsewhere",
							] as const)
								for (const directProbe of ["failure", "stop", "retryElsewhere"] as const)
									yield {
										event,
										below,
										stackTop,
										attempt,
										groups,
										reported,
										runCancelled,
										failed: new Set(failed),
										validationProbe,
										directProbe,
									};
}

function context(scenario: Scenario): (path: string) => ExprValue {
	const pullRequest = scenario.event === "stackPr" || scenario.event === "mainPr";
	const values: Record<string, ExprValue> = {
		"github.event_name": pullRequest
			? "pull_request"
			: scenario.event === "mergeGroup"
				? "merge_group"
				: "push",
		"github.run_attempt": String(scenario.attempt),
		"github.repository": "Hobo-Labs/HoBo",
		"github.ref": pullRequest ? "refs/pull/1/merge" : "refs/heads/main",
		"github.event.pull_request.draft": pullRequest ? false : null,
		"github.event.pull_request.base.ref": scenario.event === "stackPr" ? "layer" : pullRequest ? "main" : null,
		"github.event.pull_request.head.repo.full_name": pullRequest ? "Hobo-Labs/HoBo" : null,
	};
	return (path) => {
		if (Object.hasOwn(values, path)) return values[path] ?? null;
		throw new Error(`the scenario does not set ${path}`);
	};
}

function probeOutcome(probe: Probe | Scenario["directProbe"]): JobOutcome {
	if (probe === "failure") return { result: "failure" };
	return {
		result: "success",
		outputs: {
			retry: probe === "stop" ? "false" : "true",
			runner: probe === "retryHere" ? "self-hosted" : "",
		},
	};
}

function outcome(scenario: Scenario) {
	return (id: string): JobOutcome => {
		if (id === "validation-probe") return probeOutcome(scenario.validationProbe);
		if (id === "direct-probe") return probeOutcome(scenario.directProbe);
		const result = scenario.failed.has(id) ? "failure" : "success";
		if (id === "stack-top")
			return { result: scenario.stackTop, outputs: { below: String(scenario.below) } };
		if (id === "validate")
			return {
				result,
				outputs: {
					groups: scenario.groups ? "workspace" : "",
					indexes: scenario.groups ? "[0]" : "[]",
					local: scenario.groups ? "" : "success",
					"worker-evidence": "true",
					"stack-base": "",
					reported: scenario.reported ? "true" : "",
				},
			};
		return { result };
	};
}

function gateRequired(scenario: Scenario): boolean {
	if (scenario.event === "mergeGroup") return true;
	if (scenario.event === "push" || scenario.runCancelled) return false;
	return (
		scenario.event === "mainPr" ||
		scenario.stackTop !== "success" ||
		!scenario.below
	);
}

function gateSound(scenario: Scenario): boolean {
	const ran = (id: string) => !scenario.failed.has(id);
	if (scenario.runCancelled) return false;
	if (scenario.attempt === 2) return ran("validate-retry");
	const selected = scenario.groups ? [...PRIMARY, ...SPLIT] : PRIMARY;
	if (selected.every(ran)) return true;
	if (scenario.validationProbe === "retryHere") {
		if (ran("validate-direct")) return true;
		return scenario.directProbe === "retryElsewhere" && ran("validate-retry");
	}
	return scenario.validationProbe === "retryElsewhere" && ran("validate-retry");
}

function reportedByValidation(
	scenario: Scenario,
	settled: ReadonlyMap<string, Settled>,
): boolean {
	const validate = settled.get("validate");
	return (
		scenario.reported &&
		!scenario.groups &&
		validate?.result === "success" &&
		settled.get("relay-validate")?.result === "success"
	);
}

function gateClosure(graph: NeedsGraph, gate: string): NeedsGraph {
	const keep = new Set([gate, ...ancestorsOf(graph, gate)]);
	return new Map([...graph].filter(([id]) => keep.has(id)));
}

function gateVerdict(
	graph: NeedsGraph,
	gate: string,
	scenario: Scenario,
	settled: ReadonlyMap<string, Settled>,
): "skipped" | "pass" | "fail" {
	if (settled.get(gate)?.result === "skipped") return "skipped";
	const step = (graph.get(gate)?.job.steps as readonly Record<string, ExprValue>[]).find(
		(entry) => (entry.env as Record<string, ExprValue> | undefined)?.GATE !== undefined,
	);
	const source = String((step?.env as Record<string, ExprValue>).GATE)
		.trim()
		.replace(/^\$\{\{([\s\S]*)\}\}$/u, "$1");
	const evidence = settled.get("validate-parts")?.result === "success" ? "success" : "failure";
	const lookup = needsLookup(settled, (path) =>
		path === "steps.tested.outcome" ? evidence : context(scenario)(path),
	);
	return truthy(evaluateExpression(source, lookup)) ? "pass" : "fail";
}

type Mismatch = Readonly<{ scenario: Scenario; verdict: string; expected: string }>;

function check(workflowText: string, gate: string): { patterns: number; mismatches: Mismatch[] } {
	const graph = gateClosure(needsGraph(workflowText), gate);
	const patterns = new Set<string>();
	const mismatches: Mismatch[] = [];
	for (const scenario of scenarios()) {
		const settled = settleRun(graph, {
			runCancelled: scenario.runCancelled,
			context: context(scenario),
			outcome: outcome(scenario),
		});
		patterns.add(
			[...settled]
				.filter(([, job]) => job.result === "skipped")
				.map(([id]) => id)
				.join(","),
		);
		const verdict = gateVerdict(graph, gate, scenario, settled);
		const expected =
			!gateRequired(scenario) || reportedByValidation(scenario, settled)
				? "skipped"
				: gateSound(scenario)
					? "pass"
					: "fail";
		if (verdict !== expected) mismatches.push({ scenario, verdict, expected });
	}
	return { patterns: patterns.size, mismatches };
}

function describe(mismatch: Mismatch): string {
	const { scenario } = mismatch;
	return `${scenario.event} stack-top ${scenario.stackTop} attempt ${scenario.attempt} groups=${scenario.groups} reported=${scenario.reported} cancelled=${scenario.runCancelled} failed=[${[...scenario.failed].join(",")}] probes=${scenario.validationProbe}/${scenario.directProbe}: gate ${mismatch.verdict}, GateSound ${mismatch.expected}`;
}

const gates = [...REQUIRED_CHECK_GATES].map((entry) => entry.split(":") as [string, string]);
assert.ok(gates.length > 0);
for (const [file, gate] of gates) {
	const result = check(readFileSync(join(workflows, file), "utf8"), gate);
	assert.ok(result.patterns >= 10, `${file}: only ${result.patterns} skip patterns reached`);
	assert.deepEqual(result.mismatches.slice(0, 5).map(describe), [], `${file}: ${result.mismatches.length} scenarios break GateSound`);
	console.log(`${file}: ${gate} matches GateSound under ${result.patterns} skip patterns`);
}

const broken = check(readFileSync(negativeControl, "utf8"), "required-checks");
assert.ok(
	broken.mismatches.some(
		({ scenario, verdict }) =>
			scenario.event === "mergeGroup" &&
			scenario.groups &&
			!scenario.runCancelled &&
			scenario.failed.size === 0 &&
			verdict === "fail",
	),
	"the workflow from before the fix must fail a clean split merge group",
);
console.log(
	`Expected counterexample: the workflow from before the fix breaks GateSound in ${broken.mismatches.length} scenarios`,
);
