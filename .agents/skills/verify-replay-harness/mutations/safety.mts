import {
	assertionFailure,
	fullSkillMutants,
	mutatePackage,
	occurrences,
	replaceOnce,
	replaceUnique,
} from "../../../../scripts/checks/mutation-harness.mts";

const cases: readonly (readonly [string, string, string, string])[] =
	[
	[
		"event-guard",
		"src/replay/equivalence.ts",
		"if (!Number.isSafeInteger(event.seq) || event.seq < 0)",
		"if (false)"
	],
	[
		"target-guard",
		"src/replay/equivalence.ts",
		"if (!Number.isSafeInteger(sequence) || sequence < 0)",
		"if (false)"
	],
	[
		"parse-guard",
		"src/replay/parse.ts",
		"if (!Number.isSafeInteger(value))",
		"if (false)"
	],
	[
		"explicit-event-validation",
		"src/replay/equivalence.ts",
		"const defaultTarget = seqVector(capturedEvents);",
		"const defaultTarget = targetSeq === undefined ? seqVector(capturedEvents) : {};"
	],
	[
		"replay-before-callback",
		"src/replay/replayer.ts",
		"const recordedVector = seqVector(events);",
		""
	]
];

const historyGuard = "validateJournalHistory(events, id);";
const reportMarker = "const report: ReplayReport = Object.freeze({";

function replayBeforeCallback(changed: string): string {
	if (occurrences(changed, historyGuard) !== 1)
		throw new Error("replay-before-callback: expected history validation site");
	const withoutGuard = replaceOnce(changed, historyGuard, "");
	if (occurrences(withoutGuard, reportMarker) !== 1)
		throw new Error("replay-before-callback: expected report site");
	return replaceOnce(
		withoutGuard,
		reportMarker,
		`const recordedVector = seqVector(events);\n\t${reportMarker}`,
	);
}

await fullSkillMutants({
	skill: ".agents/skills/verify-replay-harness",
	prefix: "hobo-replay-safe-seq-mutant-",
	cases,
	name: ([name]) => name,
	prepare: (temp, [name, filename, before, after]) => ({
		REPLAY_HARNESS_VERIFY_PACKAGE_ROOT: mutatePackage(
			temp,
			"packages/internal/runtime/core",
			"runtime",
			filename,
			(original) => {
				const changed = replaceUnique(original, name, before, after);
				return name === "replay-before-callback"
					? replayBeforeCallback(changed)
					: changed;
			},
		),
	}),
	killed: (output) =>
		assertionFailure(output, "FAIL  test/replay/sequence-safety.test.ts >"),
	timeoutMs: 600_000,
});
