import {
	assertionFailure,
	fullSkillMutants,
	mutatePackage,
	replaceUnique,
	workerCount,
} from "../../../../scripts/checks/mutation-harness.mts";

const cases: readonly (readonly [string, string, string])[] = [
	[
		"seed-integer",
		"!Number.isInteger(seed) || ",
		""
	],
	[
		"seed-min",
		"seed < 0 || ",
		""
	],
	[
		"seed-max",
		"seed > 0xffff_ffff",
		"false"
	],
	[
		"bound-integer",
		"!Number.isSafeInteger(value) || ",
		""
	],
	[
		"bound-min",
		"value < 1",
		"false"
	],
	[
		"state-step",
		"state = (state + 0x9e3779b9) >>> 0;",
		"state = state >>> 0;"
	],
	[
		"mix",
		"Math.imul(z ^ (z >>> 16), 0x21f0aaad)",
		"z"
	],
	[
		"scale",
		"/ 0x1_0000_0000",
		"/ 0xffff_ffff"
	]
];

await fullSkillMutants({
	skill: ".agents/skills/verify-training-prng",
	prefix: "hobo-training-prng-mutant-",
	cases,
	name: ([name]) => name,
	prepare: (temp, [name, before, after]) => ({
		TRAINING_PRNG_VERIFY_PACKAGE_ROOT: mutatePackage(temp, "packages/internal/training/core", "training", "src/prng.ts", (original) =>
			replaceUnique(original, name, before, after),
		),
	}),
	killed: (output) => assertionFailure(output, "FAIL  test/prng-contract.test.ts >"),
	timeoutMs: 900_000,
	workers: workerCount("TRAINING_PRNG_MUTATION_WORKERS", 2),
});
