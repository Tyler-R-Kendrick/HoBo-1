import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	countedReplace,
	occurrences,
	pythonRepr,
	REPO_ROOT,
	replaceOnce,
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

const replace = (text: string, before: string, after: string, count = 1) =>
	countedReplace(
		text,
		before,
		after,
		count,
		(found) => `expected ${count} ${pythonRepr(before)}, found ${found}`,
	);

const early = (text: string) =>
	replace(
		text,
		'\t\t\t\tif (budgetRequiredNow() && (target.kind !== "local" || !yardUp))\n\t\t\t\t\treturn refuseBudgetFallback();\n',
		"",
	);

const fallback = (text: string) =>
	replace(
		replace(
			text,
			"if (budgetRequiredNow()) return refuseBudgetFallback();",
			"",
			5,
		),
		"if (input.budgetRequired()) return refuseBudgetFallback();",
		"",
		4,
	);

const start = (text: string) =>
	replace(
		text,
		'\temitProgress(`hobo up: ${placement.message}`);\n\tif (!(await input.inputsCurrent()))\n\t\treturn refuseChangedInputs("source-after-placement");\n\tif (input.budgetRequired()) return refuseBudgetFallback();\n\n\tconst port = await input.allocatePort();\n\tif (!(await input.inputsCurrent()))\n\t\treturn refuseChangedInputs("source-after-port");\n\tif (input.budgetRequired()) return refuseBudgetFallback();',
		'\temitProgress(`hobo up: ${placement.message}`);\n\tif (!(await input.inputsCurrent()))\n\t\treturn refuseChangedInputs("source-after-placement");\n\n\tconst port = await input.allocatePort();\n\tif (!(await input.inputsCurrent()))\n\t\treturn refuseChangedInputs("source-after-port");',
	);

function preview(text: string): string {
	const guarded =
		"const definition = await loadBindleDefinition(projectDir);\n\t\t\t\t\tif (!(await localInputsCurrent())) return refuseChangedInputs();\n\t\t\t\t\tif (budgetRequiredNow()) return refuseBudgetFallback();";
	if (occurrences(text, guarded) !== 2)
		throw new Error("expected preview and execution definition guards");
	return replaceOnce(
		text,
		guarded,
		"const definition = await loadBindleDefinition(projectDir);\n\t\t\t\t\tif (!(await localInputsCurrent())) return refuseChangedInputs();",
	);
}

const fallbackTest = "test/local-budget-fallback.test.ts";
const cases: readonly (readonly [
	string,
	(text: string) => string,
	string,
	string,
])[] = [
	[
		"early",
		early,
		"test/hosting-remote-admission.test.ts",
		"cannot bypass a production runtime",
	],
	["fallback", fallback, fallbackTest, "refuses budget-required local fallback"],
	["start", start, fallbackTest, "appears during local placement"],
	["preview", preview, fallbackTest, "introduced while the local preview loads"],
];

await withScratchPackage(
	"hobo-budget-fallback-mutants-",
	repoPath("apps/cli"),
	"hobo",
	async (scratch) => {
		const target = path.join(scratch, "src/broker-up-command.ts");
		const original = readFileSync(target, "utf8");
		const run = (file: string, pattern: string) =>
			vitestIn(
				REPO_ROOT,
				[
					file,
					"--root",
					scratch,
					"--config",
					config,
					"--maxWorkers=1",
					"--no-file-parallelism",
					"-t",
					pattern,
				],
				240_000,
			);
		const control = await run(
			fallbackTest,
			"refuses budget-required local fallback",
		);
		if (!vitestPassed(control))
			throw new Error(`control failed: ${tail(control.output, 3000)}`);
		say("Unmodified control passed");
		for (const [name, mutate, file, pattern] of cases) {
			writeFileSync(target, mutate(original));
			const result = await run(file, pattern);
			if (!vitestFailed(result, file))
				throw new Error(
					`${name} expected assertion failure missing: ${tail(result.output, 3000)}`,
				);
			say(`Expected real-code failure: ${name}`);
		}
	},
);
