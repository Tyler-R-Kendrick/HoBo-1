import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";

import { lintPrScope } from "../checks/pr-scope.mts";
import { isCommit, reachRemedy } from "../lib/base-ref.ts";
import {
	type CommandInvocation,
	commandForPlatform,
	withoutPackageManager,
} from "../lib/env.ts";
import { type JsonValue, runtimeKind } from "../lib/inspectable.ts";
import {
	type ChangedFileRecord,
	parseChangedFileRecords,
	stagedChangedFileRecords,
} from "../lib/staged-merge-files.mts";
import { type Check, selectRelevantChecks } from "./relevant-check-policy.ts";

const args = new Set(process.argv.slice(2));
const baseArg = process.argv.find((arg) => arg.startsWith("--base="));
const requestedBase =
	baseArg?.slice("--base=".length) ?? process.env.HOBO_CHECK_BASE;
const base = requestedBase ?? "HEAD~1";
const staged = args.has("--staged");
const all = args.has("--all");
const explain = args.has("--explain");
const includeBuild = args.has("--build");
const finalValidation = args.has("--final");
const externalWorkspaceTests = args.has("--external-workspace-tests");
const externalFormatCheck = args.has("--external-format-check");
const mainCiPluginAttestationCovered =
	args.has("--external-plugin-check") ||
	(process.env.GITHUB_ACTIONS === "true" &&
		process.env.GITHUB_REF === "refs/heads/main" &&
		["push", "schedule", "workflow_dispatch"].includes(
			process.env.GITHUB_EVENT_NAME?.trim() ?? "",
		));
if (externalWorkspaceTests && (staged || all || finalValidation || !baseArg)) {
	console.error(
		"--external-workspace-tests requires an explicit base and a separate required workspace test job",
	);
	process.exit(2);
}
const parallelLimit = Math.max(
	1,
	Number.parseInt(process.env.HOBO_RELEVANT_CHECK_CONCURRENCY ?? "4", 10) || 4,
);

function invocationFor(
	command: string,
	commandArgs: string[],
): CommandInvocation | undefined {
	let direct: CommandInvocation;
	try {
		direct = withoutPackageManager(command, commandArgs);
	} catch (cause) {
		cannotStart(command, commandArgs, reason(cause));
		return undefined;
	}
	const shown = direct.command === process.execPath ? "node" : direct.command;
	console.log(`\n▶ ${[shown, ...direct.args].join(" ")}`);
	return commandForPlatform(direct.command, direct.args);
}

function reason(cause: unknown): string {
	return cause instanceof Error ? cause.message : String(cause);
}

function cannotStart(command: string, commandArgs: string[], why: string) {
	console.error(`fail  ${[command, ...commandArgs].join(" ")} — ${why}`);
}

function logCheckExit(
	check: { command: string; args: string[] },
	status: number,
): void {
	const label = `${check.command} ${check.args.join(" ")}`;
	if (status === 0) console.log(`ok  ${label} (exit 0)`);
	else console.error(`fail  ${label} (exit ${status})`);
}

function run(command: string, commandArgs: string[], check?: Check) {
	const platformCommand = invocationFor(command, commandArgs);
	if (platformCommand === undefined) return 1;
	const result = spawnSync(platformCommand.command, platformCommand.args, {
		stdio: "inherit",
		shell: false,
	});
	if (result.error) {
		cannotStart(
			command,
			commandArgs,
			`could not start ${platformCommand.command}: ${result.error.message}`,
		);
	}
	const status = result.status ?? 1;
	logCheckExit(check ?? { command, args: commandArgs }, status);
	return status;
}

function runAsync(check: Check): Promise<number> {
	const platformCommand = invocationFor(check.command, check.args);
	if (platformCommand === undefined) return Promise.resolve(1);
	const child = spawn(platformCommand.command, platformCommand.args, {
		stdio: "inherit",
		shell: false,
	});

	return new Promise<number>((resolve) => {
		child.once("error", (error) => {
			cannotStart(
				check.command,
				check.args,
				`could not start ${platformCommand.command}: ${error.message}`,
			);
			resolve(1);
		});
		child.once("exit", (status) => {
			const code = status ?? 1;
			logCheckExit(check, code);
			resolve(code);
		});
	});
}

function broadSweepScript(check: Check): string | undefined {
	if (check.command !== "pnpm" || check.args[0] !== "run") return undefined;
	const script = check.args[1];
	const broad = new Set([
		"check:all",
		"test:all",
		"test:contract",
		"test:contract:consumer",
		"test:contract:provider",
		"test:unit",
		"test:unit:quiet",
		"validate:final",
	]);
	return script !== undefined && broad.has(script) ? script : undefined;
}

function assertNoImplicitBroadSweeps(checks: Check[]) {
	if (all || finalValidation) return;

	const broadChecks = checks
		.map((check) => ({ check, script: broadSweepScript(check) }))
		.filter((entry): entry is { check: Check; script: string } =>
			Boolean(entry.script),
		);

	if (broadChecks.length === 0) return;

	console.error(
		"Relevant-check policy selected broad root sweep(s) without --final or --all:",
	);
	for (const { check, script } of broadChecks) {
		console.error(`- pnpm run ${script}: ${check.reason}`);
	}
	console.error(
		"Use changed-scope, workspace-prefix, or root-only checks while iterating.",
	);
	process.exit(1);
}

async function runBounded(
	checks: Check[],
	concurrency: number,
): Promise<number[]> {
	const statuses = Array.from({ length: checks.length }, () => 1);
	let nextIndex = 0;

	async function worker() {
		while (nextIndex < checks.length) {
			const index = nextIndex;
			nextIndex += 1;
			const check = checks[index];
			if (check === undefined)
				throw new Error(`missing check at index ${index}`);
			statuses[index] = await runAsync(check);
		}
	}

	const workerCount = Math.min(concurrency, checks.length);
	await Promise.all(Array.from({ length: workerCount }, worker));
	return statuses;
}

function tryCapture(
	command: string,
	commandArgs: string[],
): string | undefined {
	const platformCommand = commandForPlatform(command, commandArgs);
	const result = spawnSync(platformCommand.command, platformCommand.args, {
		encoding: "utf8",
		shell: false,
		maxBuffer: 32 * 1024 * 1024,
	});
	if (result.error || result.status !== 0) return undefined;
	return result.stdout.trim();
}

function capture(command: string, commandArgs: string[]) {
	return tryCapture(command, commandArgs) ?? "";
}

function changedListing(commandArgs: string[]): string {
	const listed = tryCapture("git", commandArgs);
	if (listed !== undefined) return listed;
	console.error(
		all
			? "fail  agent:check — git could not list the tracked files, so no check was selected."
			: staged
				? "fail  agent:check — git could not list the staged files, so no check was selected."
				: `fail  agent:check — git could not diff against ${base}, so no check was selected. ${reachRemedy(base)}`,
	);
	process.exit(2);
}

function changedFileRecords(): ChangedFileRecord[] {
	if (all) {
		return changedListing(["ls-files"])
			.split(/\r?\n/)
			.filter(Boolean)
			.map((file) => ({ status: "M", path: file }));
	}
	if (staged) {
		const mergeAware = stagedChangedFileRecords(process.cwd(), (gitArgs) =>
			tryCapture("git", [...gitArgs]),
		);
		if (mergeAware === undefined) {
			console.error(
				"fail  agent:check — git could not list the staged files, so no check was selected.",
			);
			process.exit(2);
		}
		return mergeAware;
	}
	return parseChangedFileRecords(
		changedListing([
			"diff",
			"--name-status",
			"--find-renames=100%",
			"--diff-filter=ACMR",
			diffBase,
			"HEAD",
		]),
	);
}

function workspaceTestFiles(records: ChangedFileRecord[]) {
	return records
		.filter((record) => record.status !== "R100")
		.map((record) => record.path);
}

function stableJson(value: JsonValue): string {
	if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
	if (value !== null && runtimeKind(value) === "object") {
		const entries = Object.entries(value).sort(([left], [right]) =>
			left.localeCompare(right),
		);
		return `{${entries.map(([key, entryValue]) => `${JSON.stringify(key)}:${stableJson(entryValue)}`).join(",")}}`;
	}
	return JSON.stringify(value);
}

function rootPackageJsonScriptsOnlyChanged() {
	if (all) return false;
	const beforeRaw = staged
		? capture("git", ["show", "HEAD:package.json"])
		: capture("git", ["show", `${diffBase}:package.json`]);
	if (!beforeRaw || !fs.existsSync("package.json")) return false;

	try {
		const before = JSON.parse(beforeRaw) as { scripts?: JsonValue };
		const after = JSON.parse(fs.readFileSync("package.json", "utf8")) as {
			scripts?: JsonValue;
		};
		delete before.scripts;
		delete after.scripts;
		return stableJson(before) === stableJson(after);
	} catch {
		return false;
	}
}

if (staged && baseArg !== undefined && !isCommit(base)) {
	console.error(
		`fail  agent:check — --base=${base} is not a commit here, so no check was selected. ${reachRemedy(base)}`,
	);
	process.exit(2);
}
const diffBase = capture("git", ["merge-base", base, "HEAD"]) || base;
const records = changedFileRecords();
const event = process.env.EVENT_NAME ?? process.env.GITHUB_EVENT_NAME;
const batch =
	externalWorkspaceTests && (event === "merge_group" || event === "push");
if (!all && !batch) {
	if (explain) console.log("- lint:pr-scope (one workspace per PR)");
	else {
		const stackTopParent =
			event === "pull_request" && process.env.PR_STACK_BASE
				? process.env.PR_BASE_SHA
				: undefined;
		const status = lintPrScope(
			staged,
			staged ? requestedBase : (stackTopParent ?? base),
		);
		if (status !== 0) process.exit(status);
	}
}
const files = records.map((record) => record.path);
if (files.length === 0) {
	console.log("No changed files; skipping relevant checks.");
	console.log("ok  agent:check — nothing to validate for this scope.");
	process.exit(0);
}

const { checks, scopes } = selectRelevantChecks({
	files,
	base,
	workspaceTestFiles: workspaceTestFiles(records),
	staged,
	all,
	includeBuild,
	includeBroadSweeps: all || finalValidation,
	workspaceTestsCoveredExternally: externalWorkspaceTests,
	promotion: args.has("--promotion"),
	pluginCheckCoveredExternally: mainCiPluginAttestationCovered,
	pluginBuildCompleted:
		args.has("--promotion") &&
		externalWorkspaceTests &&
		args.has("--external-plugin-check") &&
		fs.existsSync("apps/cli/dist/bin/hobo-mcp.js") &&
		fs.existsSync("apps/agent-plugin/bin/hobo-mcp.mjs"),
	formatCoveredExternally: externalFormatCheck,
	rootPackageJsonScriptsOnlyChanged: rootPackageJsonScriptsOnlyChanged(),
});

console.log(`Changed files: ${files.length}`);
console.log(`Detected scope: ${scopes.join(", ") || "standard"}`);
if (externalWorkspaceTests)
	console.log("Workspace tests must pass in the separate required CI job.");
for (const check of checks)
	console.log(`- ${check.command} ${check.args.join(" ")} (${check.reason})`);

assertNoImplicitBroadSweeps(checks);

if (explain) process.exit(0);

for (const check of checks.filter((check) => check.serial)) {
	const status = run(check.command, check.args, check);
	if (status !== 0) process.exit(status);
}

const parallelChecks = checks.filter((check) => !check.serial);
if (parallelChecks.length > 0) {
	console.log(
		`Running ${parallelChecks.length} parallel-capable check(s) with concurrency ${parallelLimit}.`,
	);
}
const statuses = await runBounded(parallelChecks, parallelLimit);
const failed = statuses.find((status) => status !== 0);
if (failed) process.exit(failed);

console.log(
	`\nok  agent:check — ${checks.length} relevant check(s) passed` +
		(staged ? " (staged scope)" : ""),
);
process.exit(0);
