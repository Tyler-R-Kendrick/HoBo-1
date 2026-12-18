import {
	assertionFailure,
	fullSkillMutants,
	mutatePackage,
	replaceUnique,
} from "../../../../scripts/checks/mutation-harness.mts";

const cases: readonly (readonly [string, string, string, string])[] =
	[
	[
		"sequence",
		"src/replay/journal-history.ts",
		"event.seq !== index + 1",
		"event.seq < index + 1"
	],
	[
		"event-type",
		"src/replay/journal-history.ts",
		"!isNonEmptyPrimitiveString(event.type)",
		"false"
	],
	[
		"first-start",
		"src/replay/journal-history.ts",
		"index === 0 && event.type !== \"run.Started\"",
		"false"
	],
	[
		"duplicate-start",
		"src/replay/journal-history.ts",
		"index > 0 && event.type === \"run.Started\"",
		"false"
	],
	[
		"terminal-order",
		"src/replay/journal-history.ts",
		"if (terminal)\n",
		"if (false)\n"
	],
	[
		"known-runtime-type",
		"src/replay/journal-history.ts",
		"event.type.startsWith(\"run.\") && !RUNTIME_EVENT_TYPES.has(event.type)",
		"false"
	],
	[
		"resume-history",
		"src/workflow.ts",
		"validateJournalHistory(journal, runId);",
		""
	],
	[
		"replay-history",
		"src/replay/replayer.ts",
		"validateJournalHistory(events, id);",
		""
	]
];

await fullSkillMutants({
	skill: ".agents/skills/verify-workflow-journal-history",
	prefix: "hobo-journal-history-mutant-",
	cases,
	name: ([name]) => name,
	prepare: (temp, [name, filename, before, after]) => ({
		WORKFLOW_HISTORY_VERIFY_PACKAGE_ROOT: mutatePackage(
			temp,
			"packages/internal/runtime/core",
			"runtime",
			filename,
			(original) => replaceUnique(original, name, before, after),
		),
	}),
	killed: (output) =>
		assertionFailure(
			output,
			"FAIL  test/authoring/workflow-journal-history.test.ts >",
		),
	timeoutMs: 900_000,
});
