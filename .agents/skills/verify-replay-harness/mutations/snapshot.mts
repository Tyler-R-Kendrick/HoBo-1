import {
	assertionFailure,
	fullSkillMutants,
	mutatePackage,
	replaceUnique,
} from "../../../../scripts/checks/mutation-harness.mts";

const cases: readonly (readonly [string, string, string])[] = [
	[
		"event-capture",
		"const capturedEvents = events.map((event) => clone(event));",
		"const capturedEvents = events;"
	],
	[
		"read-set",
		"readSetHash: hashReadSet(capturedEvents)",
		"readSetHash: hashReadSet(events)"
	],
	[
		"target-capture",
		"const capturedTarget = Object.fromEntries(\n\t\tObject.getOwnPropertyNames(requestedTarget).map((streamId) => {\n\t\t\tif (!isNonEmptyPrimitiveString(streamId))\n\t\t\t\tthrow new TypeError(\"target stream must be a non-empty string\");\n\t\t\tconst sequence = must(\n\t\t\t\trequestedTarget[streamId],\n\t\t\t\t`target sequence for ${streamId}`,\n\t\t\t);\n\t\t\tif (!Number.isSafeInteger(sequence) || sequence < 0)\n\t\t\t\tthrow new RangeError(\n\t\t\t\t\t\"target sequence must be a non-negative safe integer\",\n\t\t\t\t);\n\t\t\treturn [streamId, sequence];\n\t\t}),\n\t);",
		"const capturedTarget = requestedTarget;"
	],
	[
		"target-hidden",
		"Object.getOwnPropertyNames(requestedTarget)",
		"Object.keys(requestedTarget)"
	],
	[
		"target-selection",
		"isAtOrBefore(event, capturedTarget)",
		"isAtOrBefore(event, requestedTarget)"
	],
	[
		"target-report",
		"seqVector: toSeqVectorEntries(capturedTarget)",
		"seqVector: toSeqVectorEntries(requestedTarget)"
	]
];

await fullSkillMutants({
	skill: ".agents/skills/verify-replay-harness",
	prefix: "hobo-replay-snapshot-mutant-",
	cases,
	name: ([name]) => name,
	prepare: (temp, [name, before, after]) => ({
		REPLAY_HARNESS_VERIFY_PACKAGE_ROOT: mutatePackage(temp, "packages/internal/runtime/core", "runtime", "src/replay/equivalence.ts", (original) =>
			replaceUnique(original, name, before, after),
		),
	}),
	killed: (output) => assertionFailure(output, "FAIL  test/replay/target-snapshot.test.ts >"),
	timeoutMs: 600_000,
});
