import {
	assertionFailure,
	fullSkillMutants,
	mutatePackage,
	occurrences,
	replaceOnce,
} from "../../../../scripts/checks/mutation-harness.mts";

const allCases: readonly (readonly [string, string, string, string, number])[] =
	[
	[
		"parsed-vector",
		"src/replay/parse.ts",
		"seqVector: Object.freeze([...seqVector]),",
		"seqVector: [...seqVector],",
		1
	],
	[
		"parsed-entry",
		"src/replay/parse.ts",
		"return Object.freeze({ streamId, seq });",
		"return { streamId, seq };",
		1
	],
	[
		"parsed-alias-entry",
		"src/replay/parse.ts",
		"return Object.freeze({ streamId, seq });",
		"return entry;",
		1
	],
	[
		"parsed-detachment",
		"src/replay/parse.ts",
		"return Object.freeze({ streamId, seq });",
		"return Object.freeze(entry);",
		1
	],
	[
		"parsed-report",
		"src/replay/parse.ts",
		"\treturn Object.freeze({\n\t\trunId,\n\t\tseqVector: Object.freeze([...seqVector]),",
		"\treturn Object({\n\t\trunId,\n\t\tseqVector: Object.freeze([...seqVector]),",
		1
	],
	[
		"parsed-orders",
		"src/replay/parse.ts",
		"return Object.freeze([...value]) as string[];",
		"return [...value] as string[];",
		1
	],
	[
		"harness-report",
		"src/replay/equivalence.ts",
		"\treturn Object.freeze({\n\t\trunId,\n\t\tseqVector: toSeqVectorEntries(capturedTarget),",
		"\treturn Object({\n\t\trunId,\n\t\tseqVector: toSeqVectorEntries(capturedTarget),",
		1
	],
	[
		"workflow-report",
		"src/replay/replayer.ts",
		"const report: ReplayReport = Object.freeze({",
		"const report: ReplayReport = Object({",
		1
	],
	[
		"produced-vector",
		"src/replay/equivalence.ts",
		"return Object.freeze(entries.map((entry) => Object.freeze(entry)));",
		"return entries.map((entry) => Object.freeze(entry));",
		1
	],
	[
		"produced-entry",
		"src/replay/equivalence.ts",
		"return Object.freeze(entries.map((entry) => Object.freeze(entry)));",
		"return Object.freeze(entries);",
		1
	],
	[
		"divergence-record",
		"src/replay/divergence.ts",
		"this.divergence = Object.freeze({",
		"this.divergence = Object({",
		1
	],
	[
		"divergence-live-order",
		"src/replay/divergence.ts",
		"liveOrder: Object.freeze(liveOrder),",
		"liveOrder,",
		1
	],
	[
		"divergence-replay-order",
		"src/replay/divergence.ts",
		"replayOrder: Object.freeze(replayOrder),",
		"replayOrder,",
		1
	],
	[
		"divergence-live-detachment",
		"src/replay/divergence.ts",
		"const liveOrder = [...input.liveOrder];",
		"const liveOrder = input.liveOrder;",
		1
	],
	[
		"divergence-replay-detachment",
		"src/replay/divergence.ts",
		"const replayOrder = [...input.replayOrder];",
		"const replayOrder = input.replayOrder;",
		1
	]
];

const selected = process.env.REPLAY_EVIDENCE_MUTANT_FILTER;
const cases = selected
	? allCases.filter(([name]) => name === selected)
	: allCases;
if (selected && cases.length === 0)
	throw new Error(`unknown mutation: ${selected}`);

await fullSkillMutants({
	skill: ".agents/skills/verify-replay-evidence",
	prefix: "hobo-replay-evidence-mutant-",
	cases,
	name: ([name]) => name,
	prepare: (temp, [name, filename, before, after, count]) => ({
		REPLAY_EVIDENCE_VERIFY_PACKAGE_ROOT: mutatePackage(
			temp,
			"packages/internal/runtime/core",
			"runtime",
			filename,
			(original) => {
				const found = occurrences(original, before);
				if (found !== count)
					throw new Error(`${name}: expected ${count} sites, found ${found}`);
				return replaceOnce(original, before, after);
			},
		),
	}),
	killed: (output) =>
		assertionFailure(output, "FAIL  test/replay/evidence-immutability.test.ts >"),
	timeoutMs: 600_000,
});
