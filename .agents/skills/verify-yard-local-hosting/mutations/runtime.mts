import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	countedReplace,
	pythonRepr,
	REPO_ROOT,
	repoPath,
	say,
	tail,
	vitestFailed,
	vitestIn,
	vitestPassed,
	withScratchPackage,
} from "../../../../scripts/checks/mutation-harness.mts";

const config = fileURLToPath(
	new URL("../models/vitest.config.mts", import.meta.url),
);
const test = "test/runtime-requirements.test.ts";

const remove = (text: string, before: string, after: string) =>
	countedReplace(
		text,
		before,
		after,
		1,
		(found) => `expected one ${pythonRepr(before)}, found ${found}`,
	);

const cases: readonly (readonly [string, (text: string) => string, string])[] =
	[
		[
			"local-scope",
			(text) => remove(text, "requiredRuntimes.length !== 0 ||", ""),
			"OCI execution authorized",
		],
		[
			"during-approval",
			(text) => remove(text, "!runtimeRequirementsCurrent() ||", ""),
			"temporarily during local authorization",
		],
		[
			"handoff",
			(text) =>
				remove(
					text,
					"const runtimeRequirementsChanged = !runtimeRequirementsCurrent();",
					"const runtimeRequirementsChanged = false;",
				),
			"during the local authorization handoff",
		],
	];

await withScratchPackage(
	"hobo-embedded-mutants-",
	repoPath("apps/cli"),
	"hobo",
	async (scratch) => {
		const target = path.join(scratch, "src/broker-runtime.ts");
		const original = repoPath("apps/cli/src/broker-runtime.ts");
		const run = (pattern: string) =>
			vitestIn(
				REPO_ROOT,
				[
					test,
					"--root",
					scratch,
					"--config",
					config,
					"--maxWorkers=1",
					"--no-file-parallelism",
					"-t",
					pattern,
				],
				180_000,
			);
		const control = await run("OCI execution authorized");
		if (!vitestPassed(control))
			throw new Error(`control failed: ${tail(control.output, 2500)}`);
		say("Unmodified control passed");
		for (const [name, mutate, pattern] of cases) {
			writeFileSync(target, mutate(readFileSync(original, "utf8")));
			const result = await run(pattern);
			if (!vitestFailed(result, test))
				throw new Error(
					`${name} expected test failure missing: ${tail(result.output, 2500)}`,
				);
			say(`Expected real-code failure: ${name}`);
		}
	},
);
