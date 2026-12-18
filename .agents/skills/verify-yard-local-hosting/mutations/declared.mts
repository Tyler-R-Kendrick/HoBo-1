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
const test = "test/declared-runtime-binding.test.ts";

const replace = (text: string, before: string, after: string) =>
	countedReplace(
		text,
		before,
		after,
		1,
		(found) => `expected one ${pythonRepr(before)}, found ${found}`,
	);

const dropKnown = (text: string) =>
	replace(
		text,
		'\t\t\t\t...declaredRuntimeRequirements().filter(\n\t\t\t\t\t(runtime): runtime is RequiredRuntimeKind =>\n\t\t\t\t\t\truntime === "oci" || runtime === "wasm",\n\t\t\t\t),\n',
		"",
	);
const dropStability = (text: string) =>
	replace(
		text,
		") &&\n\t\t\t\tcurrentDeclared.length === declaredRuntimes.length &&\n\t\t\t\tcurrentDeclared.every(\n\t\t\t\t\t(runtime, index) => runtime === declaredRuntimes[index],\n\t\t\t\t)",
		")",
	);

const cases: readonly (readonly [string, (text: string) => string, string])[] =
	[
		["known-kinds", dropKnown, "checks installation of a declared OCI runtime"],
		[
			"during-approval",
			dropStability,
			"declared requirements changed temporarily during authorization",
		],
		[
			"handoff",
			dropStability,
			"declared requirements changed during the handoff",
		],
	];

await withScratchPackage(
	"hobo-declared-mutants-",
	repoPath("apps/cli"),
	"hobo",
	async (scratch) => {
		const target = path.join(scratch, "src/broker-runtime.ts");
		const original = readFileSync(target, "utf8");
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
		const control = await run("checks installation of a declared OCI runtime");
		if (!vitestPassed(control))
			throw new Error(`control failed: ${tail(control.output, 3000)}`);
		say("Unmodified control passed");
		for (const [name, mutate, pattern] of cases) {
			writeFileSync(target, mutate(original));
			const result = await run(pattern);
			if (!vitestFailed(result, test))
				throw new Error(
					`${name} expected assertion failure missing: ${tail(result.output, 3000)}`,
				);
			say(`Expected real-code failure: ${name}`);
		}
	},
);
