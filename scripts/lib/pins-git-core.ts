import {
	type SpawnSyncOptionsWithStringEncoding,
	spawnSync,
} from "node:child_process";
import { join } from "node:path";

import { PinsError, type PinsErrorCode } from "./pins.ts";
import {
	endedBySignal,
	exitStatus,
	REPEATED_SIGNALS,
} from "./pins-git-signal.ts";
import { netTimeout } from "./pins-net.ts";

export { endedBySignal, exitStatus } from "./pins-git-signal.ts";
export { sameRepo } from "./pins-repo-url.ts";

export interface GitResult {
	readonly status: number;
	readonly stdout: string;
	readonly stderr: string;
	readonly signal?: NodeJS.Signals;
}

export function gitFailure(what: string, read: GitResult): string {
	return read.signal === undefined
		? `${what} exited ${read.status}: ${read.stderr.split("\n")[0] ?? ""}`
		: `${what} was killed by ${read.signal}`;
}

export function shellWord(value: string): string {
	return /^[\w./:@%+=,-]+$/u.test(value)
		? value
		: `'${value.replaceAll("'", `'\\''`)}'`;
}

export const UNDER_DEADLINE = `
const { spawn } = require("node:child_process");
const { signals } = require("node:os").constants;
const again = ${JSON.stringify(REPEATED_SIGNALS)};
const [ms, ...args] = process.argv.slice(1);
let child;
const group = (signal) => {
	if (child === undefined) process.exit(128 + signals[signal]);
	try { process.kill(-child.pid, signal); } catch {}
};
for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(name, () => group(name));
setImmediate(() => {
	child = spawn("git", args, { stdio: "inherit", detached: true });
	let late = false;
	const timer = setTimeout(() => {
		late = true;
		group("SIGTERM");
		setTimeout(() => { group("SIGKILL"); process.exit(124); }, 2000).unref();
	}, Number(ms));
	child.on("error", (error) => { console.error(error.message); process.exit(127); });
	child.on("exit", (code, signal) => {
		clearTimeout(timer);
		if (late) process.exit(124);
		if (code !== null) process.exit(code);
		if (!again.includes(signal)) process.exit(128 + signals[signal]);
		// git died of a signal that is safe to repeat: die of the same one.
		for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) process.removeAllListeners(name);
		process.kill(process.pid, signal);
		setTimeout(() => process.exit(128 + signals[signal]), 1000);
	});
});
`;

export const LOCAL_REPO_ENV = [
	"GIT_ALTERNATE_OBJECT_DIRECTORIES",
	"GIT_CONFIG",
	"GIT_CONFIG_PARAMETERS",
	"GIT_CONFIG_COUNT",
	"GIT_OBJECT_DIRECTORY",
	"GIT_DIR",
	"GIT_WORK_TREE",
	"GIT_IMPLICIT_WORK_TREE",
	"GIT_GRAFT_FILE",
	"GIT_INDEX_FILE",
	"GIT_NO_REPLACE_OBJECTS",
	"GIT_REPLACE_REF_BASE",
	"GIT_PREFIX",
	"GIT_SHALLOW_FILE",
	"GIT_COMMON_DIR",
	"GIT_INTERNAL_SUPER_PREFIX",
	"GIT_NAMESPACE",
] as const;

const KEPT_CONFIGURATION: ReadonlySet<string> = new Set([
	"GIT_CONFIG_PARAMETERS",
	"GIT_CONFIG_COUNT",
]);

export function gitEnvironment(
	from: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
	const env = { ...from };
	for (const name of LOCAL_REPO_ENV) {
		if (!KEPT_CONFIGURATION.has(name)) delete env[name];
	}
	return env;
}

export interface Deadline {
	readonly ms: number;
	readonly what: string;
}

export function git(
	cwd: string,
	args: readonly string[],
	env: NodeJS.ProcessEnv = {},
	deadline?: Deadline,
): GitResult {
	const [command, argv] =
		deadline === undefined
			? ["git", [...args]]
			: [
					process.execPath,
					["-e", UNDER_DEADLINE, String(deadline.ms), ...args],
				];
	const options: SpawnSyncOptionsWithStringEncoding = {
		cwd,
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
		stdio: "pipe",
		env: { ...gitEnvironment(), GIT_TERMINAL_PROMPT: "0", LC_ALL: "C", ...env },
	};
	if (deadline !== undefined) options.timeout = deadline.ms + 10_000;
	const result = spawnSync(command, argv, options);
	if (
		deadline !== undefined &&
		(result.status === 124 || isTimeout(result.error))
	) {
		throw netTimeout(deadline.what, deadline.ms);
	}
	if (result.error !== undefined) {
		throw new PinsError(
			"GIT_FAILED",
			`cannot run git: ${result.error.message}`,
		);
	}
	const status = exitStatus(result.status, result.signal);
	const stdout = (result.stdout ?? "").trim();
	const stderr = (result.stderr ?? "").trim();
	const signal = endedBySignal(
		result.status,
		result.signal,
		deadline !== undefined,
	);
	if (signal === null) return { status, stdout, stderr };
	return { status, stdout, stderr, signal };
}

function isTimeout(error: Error | undefined): boolean {
	return error !== undefined && "code" in error && error.code === "ETIMEDOUT";
}

export function must(
	cwd: string,
	args: readonly string[],
	what: string,
): string {
	const result = git(cwd, args);
	if (result.status !== 0) {
		throw new PinsError(
			"GIT_FAILED",
			`${what} failed: git ${args.join(" ")}\n${result.stderr}`,
		);
	}
	return result.stdout;
}

export function short(commit: string): string {
	return commit.slice(0, 7);
}

export class Refusal extends PinsError {
	readonly problem: string;
	readonly fix: string;
	constructor(code: PinsErrorCode, problem: string, fix: string) {
		super(code, `${problem}\nfix: ${fix}`);
		this.problem = problem;
		this.fix = fix;
	}
}

const GITLINK = /^160000 ([0-9a-f]{40}) 0\t/u;

export interface GitNeed {
	readonly major: number;
	readonly minor: number;
	readonly why: string;
}

export const MIN_GIT: GitNeed = {
	major: 2,
	minor: 31,
	why: "git rev-parse --path-format=absolute, git config --show-scope",
};

export const SPARSE_GIT: GitNeed = {
	major: 2,
	minor: 35,
	why: "git sparse-checkout set --cone, for a pin with a sparse cone",
};

let found: { said: string; major: number; minor: number } | null | undefined;

export function requireGit(root: string, need: GitNeed = MIN_GIT): void {
	if (found === undefined) {
		const said = git(root, ["--version"]).stdout;
		const match = /^git version (\d+)\.(\d+)/u.exec(said);
		found =
			match === null
				? null
				: { said, major: Number(match[1]), minor: Number(match[2]) };
	}
	if (found === null) return;
	if (
		found.major < need.major ||
		(found.major === need.major && found.minor < need.minor)
	) {
		throw new PinsError(
			"GIT_FAILED",
			`${found.said} is older than ${need.major}.${need.minor}, which the pins need (${need.why}); install git ${need.major}.${need.minor} or newer`,
		);
	}
}

export function gitlinkOf(root: string, path: string): string {
	requireGit(root);
	if (git(root, ["rev-parse", "--is-inside-work-tree"]).stdout !== "true") {
		throw new PinsError(
			"SUBMODULE_STATE",
			`${root} is not a git checkout (a zip download has no submodules); clone with git: git clone --recurse-submodules <the repository>`,
		);
	}
	const line = git(root, ["ls-files", "-s", "--", path]).stdout;
	const commit = GITLINK.exec(line)?.[1];
	if (commit === undefined) {
		throw new PinsError(
			"SUBMODULE_STATE",
			`${path} is not a submodule gitlink in this repository's index`,
		);
	}
	return commit;
}

export function isDirty(root: string, path: string): boolean {
	return (
		git(join(root, path), ["status", "--porcelain", "--untracked-files=no"])
			.stdout !== ""
	);
}

export function onAnyRef(root: string, path: string, commit: string): boolean {
	return (
		git(join(root, path), [
			"for-each-ref",
			"--contains",
			commit,
			"--count=1",
			"--format=%(refname)",
		]).stdout !== ""
	);
}

export function keepPin(root: string, path: string, commit: string): void {
	must(
		join(root, path),
		["update-ref", `refs/pins/${commit}`, commit],
		"recording the pinned commit",
	);
}

export function isShallow(root: string, path: string): boolean {
	return (
		git(join(root, path), ["rev-parse", "--is-shallow-repository"]).stdout ===
		"true"
	);
}
