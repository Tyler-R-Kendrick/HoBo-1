import { symlinkSync } from "node:fs";
import path from "node:path";
import {
	assertionFailure,
	fullSkillMutants,
	head,
	mutatePackage,
	occurrences,
	replaceEvery,
	replaceOnce,
	repoPath,
	tail,
	workerCount,
} from "../../../../scripts/checks/mutation-harness.mts";

const cases: readonly (readonly [string, string, string, number, string])[] =
	[
	[
		"active-claim",
		"if (active.has(runId))",
		"if (false && active.has(runId))",
		1,
		"FAIL  test/authoring/workflow-overlap.test.ts >"
	],
	[
		"pending-fence",
		"if (!lease.finished || lease.pending !== 0) return;",
		"if (!lease.finished) return;",
		1,
		"FAIL  test/authoring/workflow-overlap.test.ts >"
	],
	[
		"command-count",
		"lease.pending += 1;",
		"void lease.pending;",
		1,
		"FAIL  test/authoring/workflow-overlap.test.ts >"
	],
	[
		"release-after-setup-failure",
		"lease.finished = true;",
		"lease.finished = false;",
		2,
		"FAIL  test/authoring/workflow-overlap.test.ts >"
	],
	[
		"completed-step",
		"if (treeStep.terminal?.kind === \"completed\") {",
		"if (false && treeStep.terminal?.kind === \"completed\") {",
		1,
		"a durably journaled step must not run again on resume"
	],
	[
		"terminal-replay",
		"terminal &&\n\t\t\t(terminal.type === \"run.Completed\" || terminal.type === \"run.Failed\")",
		"false &&\n\t\t\t(terminal.type === \"run.Completed\" || terminal.type === \"run.Failed\")",
		1,
		"/terminal.mts:"
	],
	[
		"id-validation",
		"return nonEmpty(value, \"workflow runId\") as WorkflowRunId;",
		"return value as WorkflowRunId;",
		1,
		"FAIL  test/authoring/workflow-id-boundary.test.ts >"
	],
	[
		"start-input-snapshot",
		"const input = captureWorkflowInput(args);",
		"const input = args;",
		2,
		"FAIL  test/authoring/workflow-input-snapshot.test.ts >"
	],
	[
		"resume-input-snapshot",
		"const input = captureWorkflowInput(args);",
		"const input = args;",
		2,
		"FAIL  test/authoring/workflow-input-snapshot.test.ts >"
	],
	[
		"input-shape",
		"if (!isReproducibleJsonValue(value, new Set()))",
		"if (false)",
		1,
		"FAIL  test/authoring/workflow-input-snapshot.test.ts >"
	],
	[
		"input-aliases",
		"types.isProxy(object) || seen.has(object)",
		"types.isProxy(object)",
		1,
		"FAIL  test/authoring/workflow-input-snapshot.test.ts >"
	],
	[
		"input-proxies",
		"types.isProxy(object) || seen.has(object)",
		"seen.has(object)",
		1,
		"FAIL  test/authoring/workflow-input-snapshot.test.ts >"
	],
	[
		"input-hidden",
		"!descriptor.enumerable ||\n\t\t\t!descriptor.writable ||\n\t\t\t!descriptor.configurable",
		"!descriptor.writable ||\n\t\t\t!descriptor.configurable",
		1,
		"FAIL  test/authoring/workflow-input-snapshot.test.ts >"
	],
	[
		"input-readonly",
		"!descriptor.enumerable ||\n\t\t\t!descriptor.writable ||\n\t\t\t!descriptor.configurable",
		"!descriptor.enumerable ||\n\t\t\t!descriptor.configurable",
		1,
		"FAIL  test/authoring/workflow-input-snapshot.test.ts >"
	],
	[
		"input-configurable",
		"!descriptor.enumerable ||\n\t\t\t!descriptor.writable ||\n\t\t\t!descriptor.configurable",
		"!descriptor.enumerable ||\n\t\t\t!descriptor.writable",
		1,
		"FAIL  test/authoring/workflow-input-snapshot.test.ts >"
	],
	[
		"input-extensible",
		"!Object.isExtensible(object) ||",
		"false ||",
		1,
		"FAIL  test/authoring/workflow-input-snapshot.test.ts >"
	],
	[
		"input-symbols",
		"Object.getOwnPropertySymbols(object).length !== 0",
		"false",
		1,
		"FAIL  test/authoring/workflow-input-snapshot.test.ts >"
	]
];

const boundaryCases = new Set([
	"input-shape",
	"input-aliases",
	"input-proxies",
	"input-hidden",
	"input-readonly",
	"input-configurable",
	"input-extensible",
	"input-symbols",
]);
const lastSiteCases = new Set(["resume-input-snapshot"]);
const firstSiteCases = new Set([
	"release-after-setup-failure",
	"start-input-snapshot",
]);

function mutate(
	original: string,
	name: string,
	before: string,
	after: string,
	count: number,
): string {
	const found = occurrences(original, before);
	if (found !== count)
		throw new Error(`${name}: expected ${count} mutation sites, found ${found}`);
	if (lastSiteCases.has(name)) {
		const position = original.lastIndexOf(before);
		return (
			original.slice(0, position) +
			replaceOnce(original.slice(position), before, after)
		);
	}
	return firstSiteCases.has(name)
		? replaceOnce(original, before, after)
		: replaceEvery(original, before, after);
}

await fullSkillMutants({
	skill: ".agents/skills/verify-workflow-replay",
	prefix: "hobo-workflow-mutant-",
	cases,
	name: ([name]) => name,
	prepare: (temp, [name, before, after, count]) => {
		const target =
			name === "id-validation"
				? "src/workflow-identity.ts"
				: boundaryCases.has(name)
					? "src/workflow-value.ts"
					: "src/workflow.ts";
		const scratch = mutatePackage(
			temp,
			"packages/internal/runtime/core",
			"runtime",
			target,
			(original) => {
				symlinkSync(
					repoPath("packages/internal/runtime/local"),
					path.join(temp, "local"),
					"dir",
				);
				return mutate(original, name, before, after, count);
			},
		);
		return {
			WORKFLOW_VERIFY_PACKAGE_ROOT: scratch,
			WORKFLOW_VERIFY_SOURCE: path.join(scratch, "src/workflow.ts"),
		};
	},
	killed: (output, [, , , , expected]) => assertionFailure(output, expected),
	report: (name, output) =>
		`${name}: expected a real-code assertion failure:\n${head(output, 12000)}\n...\n${tail(output, 3000)}`,
	timeoutMs: 900_000,
	workers: workerCount("WORKFLOW_MUTATION_WORKERS", 2),
	drain: true,
});
