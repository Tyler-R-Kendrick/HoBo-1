import { fileURLToPath } from "node:url";
import {
	controlledVitestMutants,
	occurrences,
	pythonRepr,
	replaceEvery,
	replaceOnce,
} from "../../../../scripts/checks/mutation-harness.mts";

const repo =
	process.env.BROKER_JSON_VERIFY_REPO ??
	fileURLToPath(new URL("../../../..", import.meta.url));

const cases: readonly (readonly [string, string, string, string, number, string])[] =
	[
	["structural-match", "src/yard-placement/matching.ts", "!jsonValuesEqual(actual, value)", "actual !== value", 1, "matches equivalent nested JSON values"],
	["structural-rank", "src/yard-placement/matching.ts", "jsonValuesEqual(actual[k], v)", "actual[k] === v", 1, "matches equivalent nested JSON values"],
	["special-key", "src/yard-placement/types.ts", "return Object.freeze(Object.fromEntries(entries));", "return Object.freeze(Object.assign({}, Object.fromEntries(entries)));", 2, "retains special own keys"],
	["freeze", "src/yard-placement/types.ts", "Object.freeze(items);", "/* mutation: leave nested arrays writable */", 1, "keeps nested array constraints immutable"],
	["inherited", "src/yard-placement/matching.ts", "Object.hasOwn(yard.layout.properties, key)", "true", 1, "treats inherited property names as absent"]
];

await controlledVitestMutants({
	repo,
	prefix: "hobo-json-mutants-",
	source: "packages/internal/economics/broker",
	scratchName: "broker",
	config: fileURLToPath(new URL("../models/vitest.config.mts", import.meta.url)),
	cases: cases.map(([name, file, before, after, count, pattern]) => ({
		name,
		file,
		test: "test/yard-json-constraints.test.ts",
		pattern,
		early: true,
		mutate: (original) => {
			if (occurrences(original, before) !== count)
				throw new Error(`${name}: expected ${count} source matches`);
			if (count === 1) return replaceEvery(original, before, after);
			const at = original.lastIndexOf(before);
			return original.slice(0, at) + after + original.slice(at + before.length);
		},
	})),
});
