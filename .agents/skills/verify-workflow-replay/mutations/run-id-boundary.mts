import {
	occurrences,
	replaceOnce,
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
		"ID validator",
		"src/workflow-identity.ts",
		"return nonEmpty(value, \"workflow runId\") as WorkflowRunId;",
		"return value as WorkflowRunId;",
		1,
		0
	]
];

await scratchVitestMutants({
	source: "packages/internal/runtime/core",
	scratchName: "runtime",
	prefix: "hobo-workflow-id-mutant-",
	config: repoPath(
		".agents/skills/verify-workflow-replay/models/vitest.config.mts",
	),
	test: "test/authoring/workflow-id-boundary.test.ts",
	cases,
	name: ([name]) => name,
	target: ([, relative]) => relative,
	mutate: (original, [name, , before, after, count, index]) => {
		const found = occurrences(original, before);
		if (found !== count)
			throw new Error(
				`${name}: expected ${count} mutation sites, found ${found}`,
			);
		const position =
			index === 0 ? original.indexOf(before) : original.lastIndexOf(before);
		return (
			original.slice(0, position) +
			replaceOnce(original.slice(position), before, after)
		);
	},
	report: (name, output) =>
		`${name}: expected a real-code assertion failure:\n${output}`,
	restoredFailure: (output) => `restored run-ID checks failed:\n${output}`,
	restoredMessage: "Restored run-ID checks passed",
});
