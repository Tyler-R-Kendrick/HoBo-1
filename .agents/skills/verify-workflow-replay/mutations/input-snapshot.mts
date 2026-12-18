import {
	occurrences,
	replaceOccurrence,
	repoPath,
	scratchVitestMutants,
} from "../../../../scripts/checks/mutation-harness.mts";

const cases: readonly (readonly [
	string,
	string,
	string,
	string,
	number,
	number,
])[] = [
	[
		"start snapshot",
		"src/workflow.ts",
		"const input = captureWorkflowInput(args);",
		"const input = args;",
		2,
		0
	],
	[
		"resume snapshot",
		"src/workflow.ts",
		"const input = captureWorkflowInput(args);",
		"const input = args;",
		2,
		1
	],
	[
		"input validation",
		"src/workflow-value.ts",
		"if (!isReproducibleJsonValue(value, new Set()))",
		"if (false)",
		1,
		0
	],
	[
		"input aliases",
		"src/workflow-value.ts",
		"types.isProxy(object) || seen.has(object)",
		"types.isProxy(object)",
		1,
		0
	],
	[
		"input proxies",
		"src/workflow-value.ts",
		"types.isProxy(object) || seen.has(object)",
		"seen.has(object)",
		1,
		0
	]
];

await scratchVitestMutants({
	source: "packages/internal/runtime/core",
	scratchName: "runtime",
	prefix: "hobo-workflow-input-mutant-",
	config: repoPath(
		".agents/skills/verify-workflow-replay/models/vitest.config.mts",
	),
	test: "test/authoring/workflow-input-snapshot.test.ts",
	cases,
	name: ([name]) => name,
	target: ([, relative]) => relative,
	mutate: (original, [name, , before, after, count, index]) => {
		const found = occurrences(original, before);
		if (found !== count)
			throw new Error(
				`${name}: expected ${count} mutation sites, found ${found}`,
			);
		return replaceOccurrence(original, before, after, index);
	},
	report: (name, output) =>
		`${name}: expected a real-code assertion failure:\n${output}`,
	restoredFailure: (output) => `restored input checks failed:\n${output}`,
	restoredMessage: "Restored input checks passed",
});
