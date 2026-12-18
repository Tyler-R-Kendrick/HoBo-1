import {
	assertionFailure,
	fullSkillMutants,
	mutatePackage,
	replaceUnique,
	workerCount,
} from "../../../../scripts/checks/mutation-harness.mts";

const cases: readonly (readonly [string, string, string])[] = [
	[
		"retry-without-tick",
		"if (existing) {\n\t\t\tthis.#advanceClock();\n\t\t\texisting.applyCount += 1;",
		"if (existing) {\n\t\t\texisting.applyCount += 1;"
	],
	[
		"rollback-without-tick",
		"this.#advanceClock();\n\t\tthis.#restoreTenant(tenantId, blob);",
		"this.#restoreTenant(tenantId, blob);"
	],
	[
		"clock-overflow",
		"this.#clock >= Number.MAX_SAFE_INTEGER",
		"this.#clock > Number.MAX_SAFE_INTEGER"
	],
	[
		"clock-invalid-integer",
		"!Number.isSafeInteger(value) ||",
		"false ||"
	],
	[
		"clock-backward-or-negative",
		"value < 0 || value < this.#clock",
		"false"
	],
	[
		"retry-tick-too-late",
		"if (existing) {\n\t\t\tthis.#advanceClock();\n\t\t\texisting.applyCount += 1;",
		"if (existing) {\n\t\t\texisting.applyCount += 1;\n\t\t\tthis.#advanceClock();"
	],
	[
		"rollback-tick-too-late",
		"this.#advanceClock();\n\t\tthis.#restoreTenant(tenantId, blob);",
		"this.#restoreTenant(tenantId, blob);\n\t\tthis.#advanceClock();"
	]
];

await fullSkillMutants({
	skill: ".agents/skills/verify-fuzz-snapshot-clock",
	prefix: "hobo-fuzz-snapshot-mutant-",
	cases,
	name: ([name]) => name,
	prepare: (temp, [name, before, after]) => ({
		FUZZ_SNAPSHOT_VERIFY_PACKAGE_ROOT: mutatePackage(temp, "tools/fuzz", "fuzz", "src/model.ts", (original) =>
			replaceUnique(original, name, before, after),
		),
	}),
	killed: (output) => assertionFailure(output, "FAIL  test/property/control-model.test.ts >"),
	timeoutMs: 900_000,
	workers: workerCount("FUZZ_SNAPSHOT_MUTATION_WORKERS", 2),
});
