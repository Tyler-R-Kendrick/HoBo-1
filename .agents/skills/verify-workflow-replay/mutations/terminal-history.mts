import {
	occurrences,
	replaceOnce,
	repoPath,
	scratchVitestMutants,
} from "../../../../scripts/checks/mutation-harness.mts";

const guard = "if (terminal)\n";

await scratchVitestMutants({
	source: "packages/internal/runtime/core",
	scratchName: "runtime",
	prefix: "hobo-workflow-terminal-mutant-",
	config: repoPath(
		".agents/skills/verify-workflow-replay/models/vitest.config.mts",
	),
	test: "test/authoring/workflow.test.ts",
	cases: ["duplicate terminal guard"],
	name: (name) => name,
	target: () => "src/replay/journal-history.ts",
	mutate: (original) => {
		if (occurrences(original, guard) !== 1)
			throw new Error("expected one duplicate-terminal guard");
		return replaceOnce(original, guard, "if (false)\n");
	},
	report: (_name, output) =>
		`expected a real-code assertion failure:\n${output}`,
	restoredFailure: (output) => `restored terminal checks failed:\n${output}`,
	restoredMessage: "Restored terminal checks passed",
});
