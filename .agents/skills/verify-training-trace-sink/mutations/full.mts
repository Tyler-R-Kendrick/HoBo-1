import {
	assertionFailure,
	fullSkillMutants,
	mutatePackage,
	replaceUnique,
	workerCount,
} from "../../../../scripts/checks/mutation-harness.mts";

const cases: readonly (readonly [string, string, string])[] = [
	[
		"span-copy",
		"spans.push(\n\t\t\t\tObject.freeze({\n\t\t\t\t\t...span,\n\t\t\t\t\tattributes: Object.freeze({ ...span.attributes }),\n\t\t\t\t}),\n\t\t\t);",
		"spans.push(span);"
	],
	[
		"span-freeze",
		"spans.push(\n\t\t\t\tObject.freeze({\n\t\t\t\t\t...span,\n\t\t\t\t\tattributes: Object.freeze({ ...span.attributes }),\n\t\t\t\t}),\n\t\t\t);",
		"spans.push({\n\t\t\t\t...span,\n\t\t\t\tattributes: Object.freeze({ ...span.attributes }),\n\t\t\t});"
	],
	[
		"attributes-copy",
		"Object.freeze({ ...span.attributes })",
		"span.attributes"
	],
	[
		"attributes-freeze",
		"Object.freeze({ ...span.attributes })",
		"{ ...span.attributes }"
	],
	[
		"drain-reset",
		"spans = [];",
		""
	],
	[
		"drain-freeze",
		"return Object.freeze(drained);",
		"return drained;"
	]
];

await fullSkillMutants({
	skill: ".agents/skills/verify-training-trace-sink",
	prefix: "hobo-training-trace-mutant-",
	cases,
	name: ([name]) => name,
	prepare: (temp, [name, before, after]) => ({
		TRAINING_TRACE_VERIFY_PACKAGE_ROOT: mutatePackage(temp, "packages/internal/training/core", "training", "src/trace-sink.ts", (original) =>
			replaceUnique(original, name, before, after),
		),
	}),
	killed: (output) => assertionFailure(output, "FAIL  test/trace-sink-snapshots.test.ts >"),
	timeoutMs: 900_000,
	workers: workerCount("TRAINING_TRACE_MUTATION_WORKERS", 2),
});
