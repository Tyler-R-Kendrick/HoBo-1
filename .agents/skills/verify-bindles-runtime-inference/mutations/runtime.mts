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
const test = "test/bindle.test.ts";
const bothRuntimes =
	'if (runtime === "wasm" || runtime === "oci") required.add(runtime);';
const inferred = "const runtimes = requiredRuntimesForResources(resources);";

const remove = (text: string, before: string, after: string) =>
	countedReplace(
		text,
		before,
		after,
		1,
		(found) => `expected one ${pythonRepr(before)}, found ${found}`,
	);

const invent = (runtime: string) =>
	`const runtimes = [...requiredRuntimesForResources(resources), ...(Object.values(resources).some((r) => r.kind === "api" || r.kind === "web") ? ["${runtime}"] : [])];`;

function mutate(
	name: string,
	values: { bindle: string; dependencies: string },
): { bindle: string; dependencies: string } {
	let { bindle, dependencies } = values;
	if (name === "drop-oci") {
		dependencies = remove(
			dependencies,
			'if (record.kind === "container") required.add("oci");',
			"",
		);
		dependencies = remove(
			dependencies,
			bothRuntimes,
			'if (runtime === "wasm") required.add(runtime);',
		);
	}
	if (name === "drop-wasm") {
		dependencies = remove(
			dependencies,
			'if (record.kind === "wasm-component") required.add("wasm");',
			"",
		);
		dependencies = remove(
			dependencies,
			bothRuntimes,
			'if (runtime === "oci") required.add(runtime);',
		);
	}
	if (name === "invent-oci") bindle = remove(bindle, inferred, invent("oci"));
	if (name === "invent-wasm") bindle = remove(bindle, inferred, invent("wasm"));
	if (name === "drop-declared")
		bindle = remove(
			bindle,
			"runtimes: [...requirements.runtimes, ...inferredRequirements.runtimes],",
			"runtimes: [...inferredRequirements.runtimes],",
		);
	if (name === "drop-mixed")
		bindle = remove(
			bindle,
			"runtimes: [...runtimes].sort(),",
			'runtimes: [...runtimes].filter((r) => r !== "wasm" || !runtimes.includes("oci")).sort(),',
		);
	if (name === "ignore-annotations")
		dependencies = remove(dependencies, bothRuntimes, "");
	return { bindle, dependencies };
}

await withScratchPackage(
	"hobo-bindles-mutants-",
	repoPath("packages/internal/core/bindles"),
	"bindles",
	async (scratch) => {
		const bindlePath = path.join(scratch, "src/bindle.ts");
		const dependenciesPath = path.join(scratch, "src/dependencies.ts");
		const original = {
			bindle: readFileSync(bindlePath, "utf8"),
			dependencies: readFileSync(dependenciesPath, "utf8"),
		};
		const run = () =>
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
				],
				180_000,
			);
		const control = await run();
		if (!vitestPassed(control))
			throw new Error(`control failed: ${tail(control.output, 3500)}`);
		say("Unmodified control passed");
		for (const name of [
			"drop-oci",
			"drop-wasm",
			"invent-oci",
			"invent-wasm",
			"drop-declared",
			"drop-mixed",
			"ignore-annotations",
		]) {
			const changed = mutate(name, original);
			writeFileSync(bindlePath, changed.bindle);
			writeFileSync(dependenciesPath, changed.dependencies);
			const result = await run();
			if (!vitestFailed(result, test))
				throw new Error(
					`${name} expected assertion failure missing: ${tail(result.output, 3500)}`,
				);
			say(`Expected real-code failure: ${name}`);
		}
	},
);
