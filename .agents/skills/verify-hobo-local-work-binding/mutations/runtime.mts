import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	countedReplace,
	pythonRepr,
	say,
	tail,
	vitestFailed,
	vitestIn,
	vitestPassed,
	withScratchPackage,
} from "../../../../scripts/checks/mutation-harness.mts";

const repo =
	process.env.HOBO_LOCAL_WORK_REPO ??
	fileURLToPath(new URL("../../../..", import.meta.url));
const config = fileURLToPath(
	new URL("../models/vitest.config.mts", import.meta.url),
);
const test = "test/local-work-binding.test.ts";

const replace = (text: string, before: string, after: string, count = 1) =>
	countedReplace(
		text,
		before,
		after,
		count,
		(found) =>
			`expected ${count} occurrences, got ${found}: ${pythonRepr(before)}`,
	);

function snapshot(text: string): string {
	const fingerprint =
		'\t\t\t\tlet localInputsHash: `sha256:${string}` | undefined;\n\t\t\t\tif (target.kind === "local") {\n\t\t\t\t\ttry {\n\t\t\t\t\t\tlocalInputsHash = await fingerprintLocalDeployment(\n\t\t\t\t\t\t\tprojectDir,\n\t\t\t\t\t\t\thoboHome,\n\t\t\t\t\t\t);\n\t\t\t\t\t} catch {}\n\t\t\t\t}\n';
	const boundary = "\t\t\t\tif (boundary !== undefined) return boundary;\n";
	return replace(
		replace(text, fingerprint, ""),
		boundary,
		boundary + fingerprint,
	);
}

const afterApproval = (text: string) =>
	replace(
		text,
		'\temitProgress(`hobo up: ${placement.message}`);\n\tif (!(await input.inputsCurrent()))\n\t\treturn refuseChangedInputs("source-after-placement");',
		"\temitProgress(`hobo up: ${placement.message}`);",
	);

const beforeStart = (text: string) =>
	replace(
		text,
		'\tconst port = await input.allocatePort();\n\tif (!(await input.inputsCurrent()))\n\t\treturn refuseChangedInputs("source-after-port");',
		"\tconst port = await input.allocatePort();",
	);

const worker = (text: string) =>
	replace(
		text,
		'\t\tif (\n\t\t\t(await fingerprintLocalDeployment(\n\t\t\t\texecutionProjectDir,\n\t\t\t\tlaunch.hoboHome,\n\t\t\t)) !== launch.contentFingerprint\n\t\t)\n\t\t\tthrow new Error("Approved local deployment snapshot is unavailable");\n',
		"",
	);

const executeSnapshot = (text: string) =>
	replace(
		text,
		"\t\t\tprojectDir: executionProjectDir,",
		"\t\t\tprojectDir: launch.projectDir,",
	);

const contentAddress = (text: string) =>
	replace(
		text,
		'\t\tfingerprint.slice("sha256:".length),',
		'\t\t"fixed-snapshot",',
	);

const copyBytes = (text: string) =>
	replace(
		text,
		"\t\t\t\t\tawait writeFile(file, bytes, { mode });",
		'\t\t\t\t\tawait writeFile(file, Buffer.from("changed"), { mode });',
	);

const mutableOptions = (text: string) =>
	replace(
		text,
		"\t\t\texpectedContentFingerprint !== undefined &&\n\t\t\texpectedContentFingerprint !== contentFingerprint",
		"\t\t\tinput.expectedContentFingerprint !== undefined &&\n\t\t\tinput.expectedContentFingerprint !== contentFingerprint",
	);

const cases: readonly (readonly [
	string,
	string,
	(text: string) => string,
	string,
])[] = [
	[
		"digest",
		"broker-runtime.ts",
		(text) => replace(text, "\t\t\toptions.workloadDigest ??\n", ""),
		"binds the supplied project digest",
	],
	[
		"snapshot-before-import",
		"broker-up-command.ts",
		snapshot,
		"inputs changed while the initial Bindle",
	],
	[
		"after-approval",
		"broker-up-command.ts",
		afterApproval,
		"observed project changes across local placement",
	],
	[
		"before-start",
		"broker-up-command.ts",
		beforeStart,
		"project changes while the local port",
	],
	[
		"worker",
		"local-deployment-worker.ts",
		worker,
		"refuses a corrupted approved snapshot",
	],
	[
		"execute-snapshot",
		"local-deployment-worker.ts",
		executeSnapshot,
		"serves approved snapshot bytes",
	],
	[
		"content-address",
		"local-deployment-fingerprint.ts",
		contentAddress,
		"loads changed source through a new content-addressed",
	],
	[
		"copy-bytes",
		"local-deployment-fingerprint.ts",
		copyBytes,
		"loads changed source through a new content-addressed",
	],
	[
		"mutable-options",
		"local-deployment.ts",
		mutableOptions,
		"retains the approved fingerprint",
	],
];

await withScratchPackage(
	"hobo-local-work-mutants-",
	path.join(repo, "apps/cli"),
	"hobo",
	async (scratch) => {
		const files = [
			"broker-runtime.ts",
			"broker-up-command.ts",
			"local-deployment.ts",
			"local-deployment-worker.ts",
			"local-deployment-fingerprint.ts",
		];
		const original = new Map(
			files.map((file) => [
				file,
				readFileSync(path.join(scratch, "src", file), "utf8"),
			]),
		);
		const run = (pattern: string) =>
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
					"-t",
					pattern,
				],
				300_000,
			);
		for (const [name, file, mutate, pattern] of cases) {
			const control = await run(pattern);
			if (!vitestPassed(control))
				throw new Error(
					`${name} control failed: ${tail(control.output, 5000)}`,
				);
			say(`Control passed: ${name}`);
			const target = path.join(scratch, "src", file);
			const text = original.get(file) ?? "";
			writeFileSync(target, mutate(text));
			const result = await run(pattern);
			if (!vitestFailed(result, test))
				throw new Error(
					`${name} expected assertion failure missing: ${tail(result.output, 5000)}`,
				);
			say(`Expected real-code failure: ${name}`);
			writeFileSync(target, text);
		}
	},
);
