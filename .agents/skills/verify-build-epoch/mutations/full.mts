import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
	assertionFailure,
	copyPackage,
	fullSkillMutants,
	replaceUnique,
	repoPath,
	workerCount,
} from "../../../../scripts/checks/mutation-harness.mts";

const cases: readonly (readonly [string, string, string, string, string])[] =
	[
	[
		"negative",
		"componentize",
		"src/source-date-epoch.ts",
		"Number.isSafeInteger(ms) && ms >= 0",
		"Number.isSafeInteger(ms)"
	],
	[
		"local-or-non-iso",
		"componentize",
		"src/source-date-epoch.ts",
		"if (!match) return Number.NaN;",
		"if (!match) return Date.parse(raw);"
	],
	[
		"calendar",
		"componentize",
		"src/source-date-epoch.ts",
		"date.getUTCMonth() !== month - 1 ||\n\t\tdate.getUTCDate() !== day",
		"false"
	],
	[
		"overflow",
		"componentize",
		"src/source-date-epoch.ts",
		"seconds > MAX_EPOCH_SECONDS",
		"false"
	],
	[
		"hour-24",
		"componentize",
		"src/source-date-epoch.ts",
		"Number(match[4]) > 23",
		"Number(match[4]) > 24"
	],
	[
		"round-up",
		"componentize",
		"src/source-date-epoch.ts",
		"Math.floor(parseSourceDateEpochMs(sourceDateEpoch) / 1000)",
		"Math.ceil(parseSourceDateEpochMs(sourceDateEpoch) / 1000)"
	],
];

await fullSkillMutants({
	skill: ".agents/skills/verify-build-epoch",
	prefix: "hobo-build-epoch-mutant-",
	cases,
	name: ([name]) => name,
	prepare: (temp, [name, pkg, relative, before, after]) => {
		const component = copyPackage(
			repoPath("packages/internal/runtime/componentize"),
			path.join(temp, "componentize"),
		);
		const cli = copyPackage(
			repoPath("packages/internal/core/app-build"),
			path.join(temp, "cli"),
		);
		const target = path.join(pkg === "cli" ? cli : component, relative);
		writeFileSync(
			target,
			replaceUnique(readFileSync(target, "utf8"), name, before, after),
		);
		return {
			BUILD_EPOCH_COMPONENT_ROOT: component,
			BUILD_EPOCH_CLI_ROOT: cli,
			HOBO_TEST_MAX_WORKERS: "1",
		};
	},
	killed: (output, [, pkg]) =>
		assertionFailure(
			output,
			pkg === "cli"
				? "FAIL  test/container-build.test.ts >"
				: "FAIL  test/source-date-epoch.test.ts >",
		),
	timeoutMs: 900_000,
	workers: workerCount("BUILD_EPOCH_MUTATION_WORKERS", 2),
});
