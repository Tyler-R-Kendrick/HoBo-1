import {
	assertionFailure,
	fullSkillMutants,
	mutatePackage,
	occurrences,
	replaceOccurrence,
	workerCount,
} from "../../../../scripts/checks/mutation-harness.mts";

const cases: readonly (readonly [
	string,
	string,
	string,
	string,
	number,
	number,
])[] = [
	[
		"terminal-guard",
		"src/types.ts",
		"if (current === \"completed\" || current === \"canceled\") return current;",
		"",
		1,
		0
	],
	[
		"pending-update",
		"src/projection.ts",
		"if (!existing) {",
		"if (!existing) return touch(base, event, {});\n\tif (!existing) {",
		1,
		0
	],
	[
		"pending-apply",
		"src/projection.ts",
		"existing?.state ?? pendingState ?? \"scheduled\"",
		"existing?.state ?? \"scheduled\"",
		1,
		0
	],
	[
		"pending-isolation",
		"src/projection.ts",
		"const pendingStates = { ...base.pendingMaintenanceStates };",
		"const pendingStates = {};",
		2,
		1
	],
	[
		"pending-consume",
		"src/projection.ts",
		"delete pendingStates[data.maintenanceId];",
		"",
		1,
		0
	],
	[
		"invalid-update",
		"src/projection.ts",
		"if (next === undefined) return touch(base, event, {});",
		"",
		1,
		0
	]
];

await fullSkillMutants({
	skill: ".agents/skills/verify-status-page-maintenance",
	prefix: "hobo-status-maintenance-mutant-",
	cases,
	name: ([name]) => name,
	prepare: (temp, [name, relative, before, after, count, index]) => ({
		STATUS_MAINTENANCE_VERIFY_PACKAGE_ROOT: mutatePackage(
			temp,
			"packages/internal/observability/status-page",
			"status-page",
			relative,
			(original) => {
				const found = occurrences(original, before);
				if (found !== count)
					throw new Error(
						`${name}: expected ${count} mutation sites, found ${found}`,
					);
				return replaceOccurrence(original, before, after, index);
			},
		),
	}),
	killed: (output) =>
		assertionFailure(output, "FAIL  test/maintenance-lifecycle.test.ts >"),
	timeoutMs: 900_000,
	workers: workerCount("STATUS_MAINTENANCE_MUTATION_WORKERS", 2),
});
