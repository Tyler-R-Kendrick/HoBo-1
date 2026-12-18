import {
	assertionFailure,
	fullSkillMutants,
	mutatePackage,
	replaceUnique,
} from "../../../../scripts/checks/mutation-harness.mts";

const cases: readonly (readonly [string, string, string])[] = [
	[
		"descriptor-precondition",
		"if (\n\t\t!clockDescriptor ||\n\t\t!(\"value\" in clockDescriptor) ||\n\t\t!randomDescriptor ||\n\t\t!(\"value\" in randomDescriptor)\n\t)",
		"if (false)"
	],
	[
		"setup-outside-cleanup",
		"\ttry {\n\t\tDate.now = () => now;\n\t\tclockInstalled = true;\n\t\tMath.random = () => random;\n\t\trandomInstalled = true;\n\t\treturn callback();",
		"\tDate.now = () => now;\n\tclockInstalled = true;\n\tMath.random = () => random;\n\trandomInstalled = true;\n\ttry {\n\t\treturn callback();"
	],
	[
		"clock-descriptor",
		"Object.defineProperty(Date, \"now\", clockDescriptor);",
		"Date.now = clockDescriptor.value;"
	],
	[
		"random-descriptor",
		"Object.defineProperty(Math, \"random\", randomDescriptor);",
		"Math.random = randomDescriptor.value;"
	],
	[
		"independent-cleanup",
		"\t\ttry {\n\t\t\tif (randomInstalled)\n\t\t\t\tObject.defineProperty(Math, \"random\", randomDescriptor);\n\t\t} finally {\n\t\t\tif (clockInstalled) Object.defineProperty(Date, \"now\", clockDescriptor);\n\t\t}",
		"\t\tif (randomInstalled) Object.defineProperty(Math, \"random\", randomDescriptor);\n\t\tif (clockInstalled) Object.defineProperty(Date, \"now\", clockDescriptor);"
	]
];

await fullSkillMutants({
	skill: ".agents/skills/verify-replay-harness",
	prefix: "hobo-replay-harness-mutant-",
	cases,
	name: ([name]) => name,
	prepare: (temp, [name, before, after]) => ({
		REPLAY_HARNESS_VERIFY_PACKAGE_ROOT: mutatePackage(temp, "packages/internal/runtime/core", "runtime", "src/replay/equivalence.ts", (original) =>
			replaceUnique(original, name, before, after),
		),
	}),
	killed: (output) => assertionFailure(output, "FAIL  test/replay/equivalence-cleanup.test.ts >"),
	timeoutMs: 600_000,
});
