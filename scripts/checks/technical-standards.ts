import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { GIT_OUTPUT_MAX_BUFFER } from "../lib/git-output.ts";
import { trackedTsxFindings } from "./tsx-runner.mts";

type Mode = "worktree" | "staged";

let base = "";
let mode: Mode = "worktree";
let resolvedBase: string | undefined;
const failures: string[] = [];

for (const arg of process.argv.slice(2)) {
	if (arg === "--staged") {
		mode = "staged";
	} else if (arg.startsWith("--base=")) {
		base = arg.slice("--base=".length);
	} else if (arg === "--help" || arg === "-h") {
		console.log(`Usage: node scripts/checks/technical-standards.ts [--staged] [--base=<git-ref>]

Enforces HoBo's compile-time-first technical standards on changed files:
- TypeScript toolchain is declared in package metadata.
- New JavaScript-family implementation files are rejected in favor of .ts.
- Common agent rules keep the Protobuf, CUE, parse-don't-validate,
  and PACT guidance present.
- Repository-wide data-model catalogs stay forbidden; CUE-backed data models
  live beside the package/project that owns the type.
- No tracked file depends on or runs the tsx runner.`);
		process.exit(0);
	}
}

function fail(message: string): void {
	failures.push(message);
}

function requireText(file: string, pattern: RegExp, message: string): void {
	const contents = readFileSync(file, "utf8");
	if (!pattern.test(contents)) {
		fail(message);
	}
}

function run(command: string, args: string[]): string {
	const result = spawnSync(command, args, {
		encoding: "utf8",
		shell: false,
		maxBuffer: GIT_OUTPUT_MAX_BUFFER,
	});

	if (result.status !== 0) {
		throw new Error(
			`${command} ${args.join(" ")} failed\n${result.stdout}${result.stderr}`,
		);
	}

	return result.stdout;
}

function refAvailable(ref: string): boolean {
	return (
		spawnSync("git", ["rev-parse", "--verify", `${ref}^{commit}`], {
			shell: false,
			stdio: "ignore",
		}).status === 0
	);
}

function effectiveBase(): string {
	if (!base) return "";
	if (resolvedBase !== undefined) return resolvedBase;
	if (refAvailable(base)) {
		resolvedBase = base;
		return resolvedBase;
	}
	if (refAvailable("HEAD~1")) {
		console.warn(`Base ref ${base} is unavailable; falling back to HEAD~1.`);
		resolvedBase = "HEAD~1";
		return resolvedBase;
	}
	console.warn(
		`Base ref ${base} is unavailable; falling back to working tree diff.`,
	);
	resolvedBase = "";
	return resolvedBase;
}

function baseRefAvailable(): boolean {
	return Boolean(effectiveBase());
}

function existsAtBase(file: string): boolean {
	if (!baseRefAvailable()) {
		return false;
	}
	return (
		spawnSync("git", ["cat-file", "-e", `${effectiveBase()}:${file}`], {
			shell: false,
			stdio: "ignore",
		}).status === 0
	);
}

function changedFiles(statuses: readonly string[] = ["A"]): string[] {
	const baseForDiff = mode === "staged" ? "" : effectiveBase();
	const nameStatus =
		mode === "staged"
			? run("git", [
					"diff",
					"--cached",
					"--name-status",
					"--find-renames=50%",
					"--diff-filter=ACMR",
				])
			: baseForDiff
				? run("git", [
						"diff",
						"--name-status",
						"--find-renames=50%",
						"--diff-filter=ACMR",
						`${baseForDiff}...HEAD`,
					])
				: run("git", [
						"diff",
						"--name-status",
						"--find-renames=50%",
						"--diff-filter=ACMR",
						"HEAD",
					]);

	const changed = nameStatus
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean)
		.flatMap((line) => {
			const [status, firstPath, secondPath] = line.split(/\t/);
			if (!status) {
				return [];
			}
			if (status.startsWith("R")) {
				return [];
			}
			if (status.startsWith("C")) {
				return secondPath ? [{ status: "A", file: secondPath }] : [];
			}
			return firstPath ? [{ status, file: firstPath }] : [];
		})
		.filter((entry) =>
			statuses.some((status) => entry.status.startsWith(status)),
		)
		.map((entry) => entry.file);

	const addedFiles =
		mode === "staged" && base
			? changed.filter((file) => !existsAtBase(file))
			: changed;

	if (mode === "worktree" && !base) {
		const untracked = run("git", ["ls-files", "--others", "--exclude-standard"])
			.split(/\r?\n/)
			.map((line) => line.trim())
			.filter(Boolean);
		addedFiles.push(...untracked);
	}

	return addedFiles;
}

function isJavaScriptImplementationFile(file: string): boolean {
	const normalized = file.replace(/\\/g, "/");
	return (
		/^(src|scripts|test)\//.test(normalized) &&
		/\.(?:js|mjs|cjs)$/.test(normalized)
	);
}

requireText(
	"package.json",
	/"typescript"\s*:/,
	"package.json: missing TypeScript dev dependency",
);
requireText(
	"pnpm-lock.yaml",
	/typescript@6\.0\.3/,
	"pnpm-lock.yaml: missing locked TypeScript toolchain",
);
requireText(
	"AGENTS.md",
	/Protobuf/,
	"AGENTS.md: missing Protobuf agent guidance",
);
requireText("AGENTS.md", /CUE/, "AGENTS.md: missing CUE agent guidance");
requireText(
	"AGENTS.md",
	/Parse, don't validate/,
	"AGENTS.md: missing parse-don't-validate guidance",
);
requireText("AGENTS.md", /PACT/, "AGENTS.md: missing PACT agent guidance");
const newJavaScriptFiles = changedFiles()
	.filter(isJavaScriptImplementationFile)
	.sort();
if (newJavaScriptFiles.length > 0) {
	fail(
		[
			"New JavaScript-family implementation files detected; use TypeScript (.ts) for new code or track an exception in Linear:",
			...newJavaScriptFiles.map((file) => `- ${file}`),
		].join("\n"),
	);
}

const OUT_OF_BAND_HOOKS = ["build", "prebuild", "pretest"] as const;
const outOfBandBuilds: string[] = [];
for (const file of run("git", ["ls-files", "**/package.json"])
	.split(/\r?\n/)
	.map((line) => line.trim())
	.filter(Boolean)
	.filter((file) => !file.includes("node_modules") && existsSync(file))) {
	let manifest: { scripts?: Record<string, string> };
	try {
		manifest = JSON.parse(readFileSync(file, "utf8")) as typeof manifest;
	} catch {
		continue;
	}
	for (const hook of OUT_OF_BAND_HOOKS) {
		const script = manifest.scripts?.[hook];
		if (!script) continue;
		for (const segment of script.split("&&").map((part) => part.trim())) {
			if (/^pnpm(\s+--filter\s+\S+)+\s+(run\s+)?build$/.test(segment)) {
				outOfBandBuilds.push(`${file} :: ${hook} :: ${segment}`);
			}
		}
	}
}
if (outOfBandBuilds.length > 0) {
	fail(
		[
			"Package scripts must not build other workspace packages; turbo's `^build` already does, and these run uncached underneath it. Delete the segment, or use `node --experimental-strip-types <rel>/scripts/dev/ensure-built.mts` if the package needs its own output before tests:",
			...outOfBandBuilds.map((entry) => `- ${entry}`),
		].join("\n"),
	);
}

if (existsSync("contracts/data-models")) {
	fail(
		"central contracts/data-models is forbidden; CUE-backed data models must live in the owning project/package data-models folder",
	);
}

const packageJson = JSON.parse(readFileSync("package.json", "utf8")) as {
	scripts?: Record<string, string>;
};
if (packageJson.scripts?.["contracts:data-models"]) {
	fail(
		"package.json must not define contracts:data-models; do not regenerate a central data-model catalog",
	);
}

const tsxFindings = trackedTsxFindings(mode === "staged");
if (tsxFindings.length > 0) {
	fail(
		[
			"HoBo does not use the tsx runner. Run TypeScript with plain `node` (type stripping), or `node --import ./scripts/lib/ts-loader.mts` when a file needs a transform (enums, parameter properties, namespaces, decorators, `.js` specifiers for `.ts` files); Vitest runs tests itself:",
			...tsxFindings.map(
				(finding) => `- ${finding.file}:${finding.line}: ${finding.text}`,
			),
		].join("\n"),
	);
}

if (failures.length > 0) {
	console.error(failures.join("\n"));
	process.exit(1);
}

console.log("technical standards ok");
