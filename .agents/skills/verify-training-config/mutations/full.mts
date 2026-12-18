import path from "node:path";
import {
	fullSkillMutants,
	head,
	mutatePackage,
	replaceUnique,
	tail,
	workerCount,
} from "../../../../scripts/checks/mutation-harness.mts";

const cases: readonly (readonly [string, string, string, string, string])[] =
	[
	[
		"count-integer",
		"src/optimizer.ts",
		"!Number.isInteger(value)",
		"false",
		"code"
	],
	[
		"count-lower",
		"src/optimizer.ts",
		"value < 1 ||",
		"false ||",
		"code"
	],
	[
		"count-upper",
		"src/optimizer.ts",
		"value > MAX_UINT32",
		"false",
		"code"
	],
	[
		"iterations-path",
		"src/optimizer.ts",
		"\"config.maxIterations\"",
		"\"config.demosPerCandidate\"",
		"code"
	],
	[
		"demos-path",
		"src/optimizer.ts",
		"\"config.demosPerCandidate\"",
		"\"config.maxIterations\"",
		"code"
	],
	[
		"cue-iterations-upper",
		"data-models/training_optimizer.cue",
		"max_iterations?:      int & >=1 & <=4294967295",
		"max_iterations?:      int & >=1",
		"max_iterations"
	],
	[
		"cue-demos-upper",
		"data-models/training_optimizer.cue",
		"demos_per_candidate?: int & >=1 & <=4294967295",
		"demos_per_candidate?: int & >=1",
		"demos_per_candidate"
	]
];

await fullSkillMutants({
	skill: ".agents/skills/verify-training-config",
	prefix: "hobo-training-config-mutant-",
	cases,
	name: ([name]) => name,
	prepare: (temp, [name, relative, before, after]) => {
		const scratch = mutatePackage(
			temp,
			"packages/internal/training/core",
			"training",
			relative,
			(original) => replaceUnique(original, name, before, after),
		);
		return {
			TRAINING_CONFIG_VERIFY_PACKAGE_ROOT: scratch,
			TRAINING_CONFIG_VERIFY_CUE_PATH: path.join(
				scratch,
				"data-models/training_optimizer.cue",
			),
		};
	},
	killed: (output, [, , , , kind]) =>
		(kind === "code"
			? output.includes("FAIL  test/optimizer-config-bounds.test.ts >") &&
				output.includes("AssertionError")
			: output.includes(`expected CUE rejection for ${kind}=4294967296`)) &&
		!output.includes("Failed Suites") &&
		!output.includes("Parsing or semantic analysis failed"),
	report: (name, output) =>
		`${name}: expected a real-code or CUE assertion failure:\n${head(output, 10000)}\n...\n${tail(output, 3000)}`,
	timeoutMs: 900_000,
	workers: workerCount("TRAINING_CONFIG_MUTATION_WORKERS", 2),
	killedMessage: "Expected full-skill failure",
});
