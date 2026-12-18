import {
	assertionFailure,
	fullSkillMutants,
	head,
	mutatePackage,
	replaceUnique,
	tail,
	workerCount,
} from "../../../../scripts/checks/mutation-harness.mts";

const cases: readonly (readonly [string, string, string, string])[] = [
	[
		"available-overflow",
		"src/money.ts",
		"return direction === \"down\" ? Number.MAX_VALUE : candidate;",
		"return candidate;"
	],
	[
		"held-overflow",
		"src/dispatcher.ts",
		"!Number.isFinite(totalHeld) || !Number.isFinite(totalUnits)",
		"false || !Number.isFinite(totalUnits)"
	],
	[
		"unit-overflow",
		"src/dispatcher.ts",
		"!Number.isFinite(totalHeld) || !Number.isFinite(totalUnits)",
		"!Number.isFinite(totalHeld) || false"
	],
	[
		"settlement-overflow",
		"src/dispatcher.ts",
		"if (!Number.isFinite(totalSpent))",
		"if (false)"
	],
	[
		"estimate-exposure",
		"src/money.ts",
		"exposure = maxDecimal(exposure, decimal(estimatedCost));",
		"exposure = fromQuote;"
	]
];

await fullSkillMutants({
	skill: ".agents/skills/verify-budget-policy-routing",
	prefix: "hobo-budget-review-mutant-",
	cases,
	name: ([name]) => name,
	prepare: (temp, [name, filename, before, after]) => ({
		BUDGET_ROUTER_VERIFY_PACKAGE_ROOT: mutatePackage(
			temp,
			"packages/internal/economics/dispatcher",
			"dispatcher",
			filename,
			(original) => replaceUnique(original, name, before, after),
		),
	}),
	killed: (output) =>
		assertionFailure(output, "FAIL  test/", { parsing: false }),
	report: (name, output) =>
		`${name}: expected a real-code assertion failure:\n${head(output, 8000)}\n...\n${tail(output, 2000)}`,
	timeoutMs: 900_000,
	workers: workerCount("BUDGET_ROUTING_MUTATION_WORKERS", 2),
});
