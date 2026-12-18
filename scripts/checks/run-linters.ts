import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { reachRemedy } from "../lib/base-ref.ts";
import type { Rendered } from "../lib/check-verdict.mts";
import { GIT_OUTPUT_MAX_BUFFER } from "../lib/git-output.ts";
import { docsVerdict, replayLane } from "../lib/lane-verdicts.mts";

type Problem = {
	file: string;
	line: number;
	code?: string;
	command?: string;
	message: string;
};

const args = new Set(process.argv.slice(2));
const baseArg = process.argv.find((arg) => arg.startsWith("--base="));
const root = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
	"..",
);
const base =
	baseArg?.slice("--base=".length) ??
	process.env.HOBO_LINT_BASE ??
	"origin/main";
const staged = args.has("--staged");
const all = args.has("--all");

function tryCapture(
	command: string,
	commandArgs: string[],
): string | undefined {
	const result = spawnSync(command, commandArgs, {
		encoding: "utf8",
		shell: false,
		maxBuffer: GIT_OUTPUT_MAX_BUFFER,
	});
	if (result.error || result.status !== 0) return undefined;
	return result.stdout.trim();
}

function splitFiles(output: string) {
	return output
		.split(/\r?\n/)
		.map((file) => file.trim().split(path.sep).join("/"))
		.filter(Boolean);
}

function listing(
	commandArgs: string[],
	failure: string,
	remedy = "",
): string[] {
	const listed = tryCapture("git", commandArgs);
	if (listed !== undefined) return splitFiles(listed);
	console.error(
		`fail  lint:docs — ${failure}, so no docs linter ran.${remedy && ` ${remedy}`}`,
	);
	process.exit(2);
}

function changedFiles() {
	if (all) return listing(["ls-files"], "git could not list the tracked files");
	if (staged) {
		return listing(
			["diff", "--cached", "--name-only", "--diff-filter=ACMR"],
			"git could not list the staged files",
		);
	}
	const mergeBase = tryCapture("git", ["merge-base", base, "HEAD"]) || base;
	return listing(
		["diff", "--name-only", "--diff-filter=ACMR", mergeBase, "HEAD"],
		`git could not diff against ${base}`,
		reachRemedy(base),
	);
}

function isMarkdown(file: string) {
	return file.endsWith(".md") && !file.includes("/node_modules/");
}

function cliFiles(markdownFiles: string[]) {
	if (markdownFiles.includes("docs/reference/cli-verbs.md")) return undefined;
	return markdownFiles.filter((file) => {
		return (
			file === "README.md" ||
			file === "CLAUDE.md" ||
			file.startsWith("docs/reference/")
		);
	});
}

function linkFiles(markdownFiles: string[]) {
	return markdownFiles.filter((file) => {
		return (
			file === "README.md" ||
			file === "CLAUDE.md" ||
			file === "AGENTS.md" ||
			file.startsWith("docs/")
		);
	});
}

function problemLines(label: string, problems: Problem[]) {
	return problems.map((problem) => {
		const target = problem.command ?? problem.code ?? label;
		return `${problem.file}:${problem.line} ${target} - ${problem.message}\n`;
	});
}

async function lintDocs(): Promise<Rendered> {
	const files = changedFiles();
	const markdownFiles = [...new Set(files.filter(isMarkdown))].sort();

	if (markdownFiles.length === 0) {
		return {
			stdout: "lint: no changed markdown files; skipping docs linters.\n",
			stderr: "",
			exitCode: 0,
		};
	}

	const [{ checkCliDocs }, { checkDocLinks }] = await Promise.all([
		import("./cli-docs.ts"),
		import("./doc-links.ts"),
	]);
	const cliTargets = cliFiles(markdownFiles);
	const linkTargets = linkFiles(markdownFiles);
	const cliProblems =
		cliTargets?.length === 0
			? []
			: (await checkCliDocs({ root, files: cliTargets })).problems;
	const linkProblems =
		linkTargets.length === 0
			? []
			: (await checkDocLinks({ root, files: linkTargets })).problems;

	return {
		stdout: `${[
			`lint: markdown changed=${markdownFiles.length}`,
			`cli=${cliTargets ? cliTargets.length : "full"}`,
			`links=${linkTargets.length}`,
		].join(" ")}\n`,
		stderr: [
			...problemLines("cli-docs", cliProblems),
			...problemLines("doc-links", linkProblems),
		].join(""),
		exitCode: cliProblems.length > 0 || linkProblems.length > 0 ? 1 : 0,
	};
}

const rendered =
	all && path.resolve(process.cwd()) === root
		? await replayLane(root, docsVerdict, lintDocs)
		: await lintDocs();
process.stdout.write(rendered.stdout);
process.stderr.write(rendered.stderr);
process.exit(rendered.exitCode);
