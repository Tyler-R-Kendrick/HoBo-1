import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	countedReplace,
	occurrences,
	pythonRepr,
	replaceEvery,
	say,
	tail,
	vitestFailed,
	vitestIn,
	vitestPassed,
	withScratchPackage,
} from "../../../../scripts/checks/mutation-harness.mts";

const repo =
	process.env.HOBO_EMBEDDED_CAMP_VERIFY_REPO ??
	fileURLToPath(new URL("../../../..", import.meta.url));
const config = fileURLToPath(
	new URL("../models/vitest.config.mts", import.meta.url),
);
const test = "test/embedded-camp-binding.test.ts";

const replace = (text: string, before: string, after: string) =>
	countedReplace(
		text,
		before,
		after,
		1,
		() => `expected exactly one source match: ${pythonRepr(before)}`,
	);

const lateCapture = (text: string) =>
	replace(
		replace(text, "\tconst requestedCampId = options.campId;\n", ""),
		"\tconst baseRequest = buildDeploymentRequestFromParts({",
		"\tconst requestedCampId = options.campId;\n\tconst baseRequest = buildDeploymentRequestFromParts({",
	);

function liveRejection(text: string): string {
	const before = 'campId: requestedCampId ?? "unplaced",';
	if (occurrences(text, before) !== 3)
		throw new Error("expected three rejection Camp fields");
	return replaceEvery(text, before, 'campId: options.campId ?? "unplaced",');
}

const cases: readonly (readonly [string, (text: string) => string, string])[] =
	[
		["capture", lateCapture, "keeps the requested Camp when the caller changes"],
		[
			"rejection",
			liveRejection,
			"reports the original Camp when a changed request is rejected",
		],
		[
			"forward",
			(text) =>
				replace(
					text,
					"requestedCampId === undefined",
					"true || requestedCampId === undefined",
				),
			"rejects an explicit Camp in a different Yard",
		],
		[
			"return",
			(text) =>
				replace(
					text,
					"const campId = receipt.selectedCampId;",
					"const campId = options.campId ?? receipt.selectedCampId;",
				),
			"returns the same explicit Camp",
		],
	];

await withScratchPackage(
	"hobo-embedded-camp-mutants-",
	path.join(repo, "apps/cli"),
	"hobo",
	async (scratch) => {
		const source = path.join(scratch, "src/broker-runtime.ts");
		const original = readFileSync(source, "utf8");
		const run = (pattern?: string) =>
			vitestIn(
				repo,
				[
					test,
					"--root",
					scratch,
					"--config",
					config,
					"--maxWorkers=1",
					"--no-file-parallelism",
					...(pattern === undefined ? [] : ["-t", pattern]),
				],
				180_000,
			);
		const control = await run();
		if (!vitestPassed(control))
			throw new Error(
				`unmodified control failed: ${tail(control.output, 5000)}`,
			);
		say("Unmodified control passed");
		for (const [name, mutate, pattern] of cases) {
			writeFileSync(source, mutate(original));
			const result = await run(pattern);
			if (!vitestFailed(result, test))
				throw new Error(
					`${name} expected assertion failure missing: ${tail(result.output, 5000)}`,
				);
			say(`Expected real-code failure: ${name}`);
			writeFileSync(source, original);
		}
	},
);
