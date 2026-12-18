import {
	replaceUnique,
	repoPath,
	scratchVitestMutants,
} from "../../../../scripts/checks/mutation-harness.mts";

const cases: readonly (readonly [string, string, string, string])[] =
	[
	[
		"step result",
		"src/workflow.ts",
		"const result = captureWorkflowResult(value, name);",
		"const result = value;"
	],
	[
		"workflow result",
		"src/workflow.ts",
		"const result = captureWorkflowResult(value);",
		"const result = value;"
	],
	[
		"result validation",
		"src/workflow-value.ts",
		"if (!isReproducibleJsonValue(value, new Set()))",
		"if (false)"
	],
	[
		"result capture",
		"src/workflow-value.ts",
		"const captured = cloneAsJson(value);",
		"const captured = value;"
	],
	[
		"completed step replay",
		"src/workflow.ts",
		"if (treeStep.terminal?.kind === \"completed\") {",
		"if (false && treeStep.terminal?.kind === \"completed\") {"
	],
	[
		"terminal replay",
		"src/workflow.ts",
		"terminal &&\n\t\t\t(terminal.type === \"run.Completed\" || terminal.type === \"run.Failed\")",
		"false &&\n\t\t\t(terminal.type === \"run.Completed\" || terminal.type === \"run.Failed\")"
	]
];

await scratchVitestMutants({
	source: "packages/internal/runtime/core",
	scratchName: "runtime",
	prefix: "hobo-workflow-result-mutant-",
	config: repoPath(
		".agents/skills/verify-workflow-replay/models/vitest.config.mts",
	),
	test: "test/authoring/workflow-result-snapshot.test.ts",
	cases,
	name: ([name]) => name,
	target: ([, relative]) => relative,
	mutate: (original, [name, , before, after]) =>
		replaceUnique(original, name, before, after),
	report: (name, output) =>
		`${name}: expected a real-code assertion failure:\n${output}`,
	restoredFailure: (output) => `restored result checks failed:\n${output}`,
	restoredMessage: "Restored result checks passed",
});
