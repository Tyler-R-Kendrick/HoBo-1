import {
	assertionFailure,
	fullSkillMutants,
	mutatePackage,
	replaceUnique,
	workerCount,
} from "../../../../scripts/checks/mutation-harness.mts";

const cases: readonly (readonly [string, string, string])[] = [
	[
		"reward-finite",
		"!Number.isFinite(reward.score)",
		"false"
	],
	[
		"reward-lower",
		"reward.score < 0",
		"false"
	],
	[
		"reward-upper",
		"reward.score > 1",
		"false"
	],
	[
		"trace-before-validation",
		"const pool = demoPool(request.trajectories);",
		"sink.record({ id: \"premature\", parentId: \"\", kind: \"CHAIN\", name: \"premature\", inputDigest: \"sha256:premature\", score: 0, decision: \"kept\", attributes: {} });\n\t\tconst pool = demoPool(request.trajectories);"
	],
	[
		"strict-ties",
		"proposal.score > best.score",
		"proposal.score >= best.score"
	],
	[
		"keep-best",
		"best === undefined || proposal.score > best.score",
		"true"
	],
	[
		"winner-digest",
		"winnerDigest: winner.digest,",
		"winnerDigest: \"\","
	],
	[
		"winner-score",
		"winnerScore: winner.score,",
		"winnerScore: -1,"
	]
];

await fullSkillMutants({
	skill: ".agents/skills/verify-training-selection",
	prefix: "hobo-training-selection-mutant-",
	cases,
	name: ([name]) => name,
	prepare: (temp, [name, before, after]) => ({
		TRAINING_SELECTION_VERIFY_PACKAGE_ROOT: mutatePackage(temp, "packages/internal/training/core", "training", "src/optimizer.ts", (original) =>
			replaceUnique(original, name, before, after),
		),
	}),
	killed: (output) => assertionFailure(output, "FAIL  test/optimizer-selection.test.ts >"),
	timeoutMs: 900_000,
	workers: workerCount("TRAINING_SELECTION_MUTATION_WORKERS", 2),
});
