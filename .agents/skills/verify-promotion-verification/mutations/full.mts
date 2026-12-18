import {
	assertionFailure,
	fullSkillMutants,
	mutatePackage,
	replaceUnique,
	tail,
} from "../../../../scripts/checks/mutation-harness.mts";

const cases: readonly (readonly [string, string, string, string])[] =
	[
	[
		"verification",
		"if (result.verdict !== VerificationVerdict.PASS)",
		"if (false)",
		"verification.property.test.ts"
	],
	[
		"promotion-binding",
		"if (!sameRequest(persisted, input, intent, preview))",
		"if (false)",
		"request-binding.property.test.ts"
	],
	[
		"rollback-binding",
		"if (reservation.meta?.rollbackRequestFingerprint !== fingerprint)",
		"if (false)",
		"request-binding.property.test.ts"
	],
	[
		"request-snapshot",
		"const request = Object.freeze({ ...input });",
		"const request = input;",
		"request-binding.property.test.ts"
	],
	[
		"legacy-protocol",
		"if (reservation.meta?.rollbackExecutionProtocol !== 2)",
		"if (false)",
		"rollback-execution.test.ts"
	],
	[
		"stored-claim",
		"executionVerified =\n\t\t\t\t\tstored.length === 1 &&\n\t\t\t\t\tmatchesExecution(claimed) &&\n\t\t\t\t\tmatchesExecution(stored[0]);",
		"executionVerified = matchesExecution(claimed);",
		"rollback-execution.test.ts"
	],
	[
		"returned-claim",
		"\t\t\t\t\tmatchesExecution(claimed) &&\n",
		"",
		"rollback-execution.test.ts"
	],
	[
		"execution-token",
		"event.meta?.rollbackExecutionToken === executionToken",
		"true",
		"fleet-policy.test.ts"
	]
];

await fullSkillMutants({
	skill: ".agents/skills/verify-promotion-verification",
	prefix: "hobo-promotion-mutant-",
	cases,
	name: ([name]) => name,
	prepare: (temp, [name, before, after]) => ({
		PROMOTION_VERIFY_PACKAGE_ROOT: mutatePackage(
			temp,
			"packages/internal/cd/core",
			"cd",
			"src/promotion/service.ts",
			(original) => replaceUnique(original, name, before, after),
		),
	}),
	killed: (output, [, , , test]) =>
		assertionFailure(output, `FAIL  test/promotion/${test} >`),
	report: (name, output) =>
		`${name}: expected a real-code assertion failure:\n${tail(output, 6000)}`,
	timeoutMs: 600_000,
	workers: 2,
	drain: true,
});
