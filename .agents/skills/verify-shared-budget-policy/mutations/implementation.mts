import {
	occurrences,
	replaceOnce,
	repoPath,
	scratchVitestMutants,
} from "../../../../scripts/checks/mutation-harness.mts";

const cases: readonly (readonly [string, string, string])[] = [
	[
		"scope shape",
		"if (!isJsonObject(identity))",
		"if (false)"
	],
	[
		"scope Unicode",
		"const IDENTIFIER = /^[^\\p{Cc}\\p{Cs}]{1,200}$/u;",
		"const IDENTIFIER = /^[^\\p{Cc}]{1,200}$/u;"
	],
	[
		"target Unicode",
		"const TARGET = /^[^\\p{Cc}\\p{Cs}]{0,200}$/u;",
		"const TARGET = /^[^\\p{Cc}]{0,200}$/u;"
	],
	[
		"null constraints",
		"value.constraints === undefined ? [] : value.constraints",
		"value.constraints ?? []"
	],
	[
		"context shape",
		"if (!isJsonObject(context))",
		"if (false)"
	],
	[
		"measurement collection",
		"if (!Array.isArray(context.measurements))",
		"if (false && !Array.isArray(context.measurements))"
	],
	[
		"measurement record",
		"return refuse(\"budget.policy.measurement\", \"invalid trusted measurement\");",
		"void 0;"
	],
	[
		"projected cost",
		"if (projected > BigInt(parsed.limitMicros))",
		"if (false && projected > BigInt(parsed.limitMicros))"
	],
	[
		"native admission",
		"if (requiresNativeBound && context.phase !== \"plan\")",
		"if (false && requiresNativeBound && context.phase !== \"plan\")"
	]
];

await scratchVitestMutants({
	source: "packages/internal/core/kernel",
	scratchName: "core",
	prefix: "hobo-shared-policy-mutant-",
	config: repoPath(
		".agents/skills/verify-shared-budget-policy/models/vitest.config.mts",
	),
	test: "test/budget-policy.property.test.ts",
	cases,
	name: ([name]) => name,
	target: () => "src/ports/budget-policy.ts",
	mutate: (original, [name, before, after]) => {
		if (occurrences(original, before) !== 1)
			throw new Error(`${name}: expected one mutation site`);
		return replaceOnce(original, before, after);
	},
	assertion: false,
	report: (name, output) =>
		`${name}: expected a real-code test failure:\n${output}`,
	restoredFailure: (output) => `restored policy checks failed:\n${output}`,
	restoredMessage: "Restored policy checks passed",
});
