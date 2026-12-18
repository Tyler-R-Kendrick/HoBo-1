import {
	assertionFailure,
	fullSkillMutants,
	mutatePackage,
	replaceUnique,
	occurrences,
	replaceOnce,
	workerCount,
} from "../../../../scripts/checks/mutation-harness.mts";

const cases: readonly (readonly [string, string, string])[] = [
	[
		"eager-record",
		"traceBatch.push(",
		"sink.record("
	],
	[
		"skip-commit",
		"for (const span of traceBatch) sink.record(span);",
		""
	],
	[
		"drop-previous",
		"for (const span of traceBatch) sink.record(span);",
		"sink.drain();\n\t\tfor (const span of traceBatch) sink.record(span);"
	],
	[
		"commit-before-validation",
		"const candidate = parseTrainingCandidate({",
		"for (const span of traceBatch) sink.record(span);\n\t\tconst candidate = parseTrainingCandidate({"
	]
];

function special(name: string, mutated: string): string {
	let changed = mutated;
	if (name === "commit-before-validation") {
		const final = "for (const span of traceBatch) sink.record(span);\n\t\treturn candidate;";
		if (occurrences(changed, final) !== 1)
			throw new Error("commit-before-validation: expected final batch commit");
		changed = replaceOnce(changed, final, "return candidate;");
	}
	return changed;
}

await fullSkillMutants({
	skill: ".agents/skills/verify-training-trace-commit",
	prefix: "hobo-training-trace-commit-mutant-",
	cases,
	name: ([name]) => name,
	prepare: (temp, [name, before, after]) => ({
		TRAINING_TRACE_COMMIT_VERIFY_PACKAGE_ROOT: mutatePackage(temp, "packages/internal/training/core", "training", "src/optimizer.ts", (original) =>
			special(name, replaceUnique(original, name, before, after)),
		),
	}),
	killed: (output) => assertionFailure(output, "FAIL  test/optimizer-selection.test.ts >"),
	timeoutMs: 900_000,
	workers: workerCount("TRAINING_TRACE_COMMIT_MUTATION_WORKERS", 2),
});
