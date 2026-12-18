import {
	assertionFailure,
	fullSkillMutants,
	head,
	mutatePackage,
	occurrences,
	replaceOnce,
	replaceUnique,
	tail,
	workerCount,
} from "../../../../scripts/checks/mutation-harness.mts";

const cases: readonly (readonly [string, string, string, string])[] =
	[
	[
		"unshared-teardown",
		"src/harness.ts",
		"if (entry.closing !== undefined) return entry.closing;",
		"if (entry.closing !== undefined) return;"
	],
	[
		"unfenced-redeploy",
		"src/harness.ts",
		"await existing.closing;\n\t\t\treturn ensure(bindle);",
		"states.delete(bindle);\n\t\t\treturn ensure(bindle);"
	],
	[
		"ignore-failed-teardown",
		"src/harness.ts",
		"if (existing?.closeFailure !== undefined) throw existing.closeFailure.cause;",
		""
	],
	[
		"reuse-closed-graph",
		"src/harness.ts",
		"await existing.closing;\n\t\t\treturn ensure(bindle);",
		"await existing.closing;\n\t\t\treturn existing.state;"
	],
	[
		"reentrant-start",
		"src/harness.ts",
		"const pending = Promise.resolve().then(async (): Promise<HarnessState> => {",
		"const pending = (async (): Promise<HarnessState> => {"
	],
	[
		"skip-startup-cleanup",
		"src/lanes/in-process.ts",
		"await closeServers(opened);",
		"void opened;"
	],
	[
		"drop-startup-fence",
		"src/harness.ts",
		"if (cause instanceof InProcessStartupCleanupError) {\n\t\t\t\tentry.closeFailure = { cause };",
		"if (false && cause instanceof InProcessStartupCleanupError) {\n\t\t\t\tentry.closeFailure = { cause };"
	],
	[
		"mutable-startup-cleanup-error",
		"src/lanes/in-process.ts",
		"Object.freeze(this);",
		""
	],
	[
		"ignore-cleanup-error",
		"src/lanes/in-process.ts",
		"if (failures.length > 0)",
		"if (false)"
	],
	[
		"forget-teardown-error",
		"src/harness.ts",
		"entry.closeFailure = { cause };\n\t\t\t\t\t\tthrow cause;",
		"throw cause;"
	]
];

const pendingEnd =
	"\n\t\t});\n\t\tconst entry: HarnessEntry = { state: pending };";

await fullSkillMutants({
	skill: ".agents/skills/verify-testing-harness-lifecycle",
	prefix: "hobo-testing-lifecycle-mutant-",
	cases,
	name: ([name]) => name,
	prepare: (temp, [name, filename, before, after]) => ({
		TESTING_LIFECYCLE_VERIFY_PACKAGE_ROOT: mutatePackage(
			temp,
			"packages/internal/testing/core",
			"testing",
			filename,
			(original) => {
				const changed = replaceUnique(original, name, before, after);
				if (name !== "reentrant-start") return changed;
				if (occurrences(changed, pendingEnd) !== 1)
					throw new Error(`${name}: missing pending closure`);
				return replaceOnce(
					changed,
					pendingEnd,
					"\n\t\t})();\n\t\tconst entry: HarnessEntry = { state: pending };",
				);
			},
		),
	}),
	killed: (output) =>
		assertionFailure(output, "FAIL  test/", { parsing: false }),
	report: (name, output) =>
		`${name}: expected a real-code assertion failure:\n${head(output, 8000)}\n...\n${tail(output, 3000)}`,
	timeoutMs: 900_000,
	workers: workerCount("TESTING_LIFECYCLE_MUTATION_WORKERS", 2),
});
