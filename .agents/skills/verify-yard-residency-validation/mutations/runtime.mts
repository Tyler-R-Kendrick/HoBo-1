import { fileURLToPath } from "node:url";
import {
	controlledVitestMutants,
	occurrences,
	replaceEvery,
} from "../../../../scripts/checks/mutation-harness.mts";

const repo =
	process.env.BROKER_RESIDENCY_VERIFY_REPO ??
	fileURLToPath(new URL("../../../..", import.meta.url));

const check = "\t\tconst jurisdiction = parseYardResidencyTag(entry);";
const cases: readonly (readonly [string, string, string, string, string, string])[] =
	[
	["matching", "src/yard-placement/matching.ts", check, "\t\tif (yard.layout.residency.includes(entry)) return undefined;\n" + check, "test/yard-residency-validation.test.ts", "rejects invalid atlantis even if"],
	["request", "src/yard-placement/residency.ts", "\t\t\t\tparseYardResidencyTag(entry);", "\t\t\t\t/* omit preflight */", "test/yard-residency-validation.test.ts", "refuses invalid atlantis before preparing a quote"],
];

await controlledVitestMutants({
	repo,
	prefix: "hobo-residency-mutant-",
	source: "packages/internal/economics/broker",
	scratchName: "broker",
	config: fileURLToPath(new URL("../models/vitest.config.mts", import.meta.url)),
	cases: cases.map(([name, file, before, after, test, pattern]) => ({
		name,
		file,
		test,
		pattern,
		early: true,
		mutate: (original) => {
			if (occurrences(original, before) !== 1)
				throw new Error(`${name}: expected exactly one source location`);
			return replaceEvery(original, before, after);
		},
	})),
});
