import {
	assertionFailure,
	fullSkillMutants,
	mutatePackage,
	replaceUnique,
} from "../../../../scripts/checks/mutation-harness.mts";

const cases: readonly (readonly [string, string, string])[] = [
	[
		"prototype-collision",
		"\tconst positions = new Map<string, number>();\n\tfor (const event of events) {\n\t\tif (!isNonEmptyPrimitiveString(event.streamId))\n\t\t\tthrow new TypeError(\"event stream must be a non-empty string\");\n\t\tif (!Number.isSafeInteger(event.seq) || event.seq < 0)\n\t\t\tthrow new RangeError(\n\t\t\t\t\"event sequence must be a non-negative safe integer\",\n\t\t\t);\n\t\tpositions.set(\n\t\t\tevent.streamId,\n\t\t\tMath.max(positions.get(event.streamId) ?? 0, event.seq),\n\t\t);\n\t}\n\treturn stableObject(Object.fromEntries(positions));",
		"\treturn stableObject(events.reduce<SeqVector>((position, event) => {\n\t\tif (!isNonEmptyPrimitiveString(event.streamId))\n\t\t\tthrow new TypeError(\"event stream must be a non-empty string\");\n\t\tif (!Number.isSafeInteger(event.seq) || event.seq < 0)\n\t\t\tthrow new RangeError(\"event sequence must be a non-negative safe integer\");\n\t\tposition[event.streamId] = Math.max(position[event.streamId] ?? 0, event.seq);\n\t\treturn position;\n\t}, {}));"
	],
	[
		"inherited-target",
		"\tconst limit = Object.hasOwn(targetSeq, event.streamId)\n\t\t? targetSeq[event.streamId]\n\t\t: undefined;",
		"\tconst limit = targetSeq[event.streamId];"
	]
];

await fullSkillMutants({
	skill: ".agents/skills/verify-replay-harness",
	prefix: "hobo-replay-vector-mutant-",
	cases,
	name: ([name]) => name,
	prepare: (temp, [name, before, after]) => ({
		REPLAY_HARNESS_VERIFY_PACKAGE_ROOT: mutatePackage(temp, "packages/internal/runtime/core", "runtime", "src/replay/equivalence.ts", (original) =>
			replaceUnique(original, name, before, after),
		),
	}),
	killed: (output) => assertionFailure(output, "FAIL  test/replay/sequence-vector.test.ts >"),
	timeoutMs: 600_000,
});
