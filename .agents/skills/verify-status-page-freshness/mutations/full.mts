import {
	assertionFailure,
	fullSkillMutants,
	mutatePackage,
	replaceUnique,
	workerCount,
} from "../../../../scripts/checks/mutation-harness.mts";

const cases: readonly (readonly [string, string, string])[] = [
	[
		"budget-validation",
		"!Number.isSafeInteger(value) || value < 0",
		"false"
	],
	[
		"future-guard",
		"signalAgeMs >= 0 &&",
		""
	],
	[
		"expired-guard",
		"signalAgeMs <= budgetMs",
		"true"
	],
	[
		"inclusive-start",
		"signalAgeMs >= 0",
		"signalAgeMs > 0"
	],
	[
		"inclusive-end",
		"signalAgeMs <= budgetMs",
		"signalAgeMs < budgetMs"
	]
];

await fullSkillMutants({
	skill: ".agents/skills/verify-status-page-freshness",
	prefix: "hobo-status-freshness-mutant-",
	cases,
	name: ([name]) => name,
	prepare: (temp, [name, before, after]) => ({
		STATUS_FRESHNESS_VERIFY_PACKAGE_ROOT: mutatePackage(temp, "packages/internal/observability/status-page", "status-page", "src/model.ts", (original) =>
			replaceUnique(original, name, before, after),
		),
	}),
	killed: (output) => assertionFailure(output, "FAIL  test/freshness-window.test.ts >"),
	timeoutMs: 900_000,
	workers: workerCount("STATUS_FRESHNESS_MUTATION_WORKERS", 2),
});
