import {
	assertionFailure,
	fullSkillMutants,
	mutatePackage,
	occurrences,
	replaceOccurrence,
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
		"primitive",
		"src/workflow-value.ts",
		"return Object(value) !== value && isJsonString(value);",
		"return isJsonString(value);",
		1,
		0
	],
	[
		"nonempty",
		"src/workflow-value.ts",
		"return isPrimitiveString(value) && value.length > 0;",
		"return isPrimitiveString(value);",
		1,
		0
	],
	[
		"parsed-mode",
		"src/replay/parse.ts",
		"!isPrimitiveString(value) || !MODES.has",
		"Object.prototype.toString.call(value) !== \"[object String]\" || !MODES.has",
		1,
		0
	],
	[
		"parsed-order",
		"src/replay/parse.ts",
		"value.some((entry) => !isPrimitiveString(entry))",
		"value.some(() => false)",
		1,
		0
	],
	[
		"event-stream",
		"src/replay/equivalence.ts",
		"if (!isNonEmptyPrimitiveString(event.streamId))",
		"if (false)",
		2,
		0
	],
	[
		"read-set-stream",
		"src/replay/equivalence.ts",
		"if (!isNonEmptyPrimitiveString(event.streamId))",
		"if (false)",
		2,
		1
	],
	[
		"target-stream",
		"src/replay/equivalence.ts",
		"if (!isNonEmptyPrimitiveString(streamId))",
		"if (false)",
		1,
		0
	],
	[
		"journal-stream",
		"src/replay/journal-stream.ts",
		"if (event.streamId !== streamId)",
		"if (false)",
		1,
		0
	],
	[
		"journal-snapshot",
		"src/replay/journal-stream.ts",
		"const captured = events.map((event): EventEnvelope => {\n\t\tconst { data, ...envelope } = event;\n\t\treturn { ...structuredClone(envelope), data: snapshotJournalData(data) };\n\t});",
		"const captured = [...events];",
		1,
		0
	],
	[
		"resume-stream",
		"src/workflow.ts",
		"const journal = captureJournalStream(\n\t\t\tawait store.readStream(streamId),\n\t\t\tstreamId,\n\t\t);",
		"const journal = await store.readStream(streamId);",
		1,
		0
	],
	[
		"journal-read-stream",
		"src/workflow.ts",
		"const events = captureJournalStream(\n\t\t\t\tawait store.readStream(streamId),\n\t\t\t\tstreamId,\n\t\t\t);",
		"const events = await store.readStream(streamId);",
		1,
		0
	],
	[
		"replay-stream",
		"src/replay/replayer.ts",
		"const events = captureJournalStream(\n\t\tawait store.readStream(streamId),\n\t\tstreamId,\n\t);",
		"const events = await store.readStream(streamId);",
		1,
		0
	]
];

await fullSkillMutants({
	skill: ".agents/skills/verify-replay-stream-identity",
	prefix: "hobo-replay-stream-mutant-",
	cases,
	name: ([name]) => name,
	prepare: (temp, [name, filename, before, after, count, index]) => ({
		REPLAY_STREAM_VERIFY_PACKAGE_ROOT: mutatePackage(
			temp,
			"packages/internal/runtime/core",
			"runtime",
			filename,
			(original) => {
				const found = occurrences(original, before);
				if (found !== count)
					throw new Error(`${name}: expected ${count} sites, found ${found}`);
				return replaceOccurrence(original, before, after, index);
			},
		),
	}),
	killed: (output) =>
		assertionFailure(output, "FAIL  test/replay/stream-identity.test.ts >"),
	timeoutMs: 900_000,
});
