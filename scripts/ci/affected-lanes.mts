import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { posix } from "node:path";
import process from "node:process";
import {
	isWorkspaceContainer,
	matchesWorkspaceGlob,
	packageDirsByName,
	readWorkspaceGlobs,
} from "../lib/workspace-packages.mts";

export type AffectedLanes =
	| { readonly mode: "skip"; readonly reason: string }
	| { readonly mode: "all"; readonly reason: string }
	| { readonly mode: "filtered"; readonly filters: readonly string[] };

export type RootConfigPath =
	| "package.json"
	| "turbo.json"
	| "mise.toml"
	| "mise.lock";
export type ReadRootFile = (
	path: RootConfigPath,
	side: "base" | "head",
) => string | undefined;

type JsonValue =
	| string
	| number
	| boolean
	| null
	| readonly JsonValue[]
	| JsonObject;
interface JsonObject {
	readonly [key: string]: JsonValue;
}

const tagOf = Object.prototype.toString;

function isJsonObject<T>(value: T): value is T & JsonObject {
	return tagOf.call(value) === "[object Object]";
}

function parseRootObject(text: string | undefined): JsonObject | undefined {
	if (text === undefined) return undefined;
	try {
		const value: unknown = JSON.parse(text);
		return isJsonObject(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

function jsonEqual(
	base: JsonValue | undefined,
	head: JsonValue | undefined,
): boolean {
	if (base === head) return true;
	if (Array.isArray(base) || Array.isArray(head)) {
		return (
			Array.isArray(base) &&
			Array.isArray(head) &&
			base.length === head.length &&
			base.every((entry, index) => jsonEqual(entry, head[index]))
		);
	}
	if (!isJsonObject(base) || !isJsonObject(head)) return false;
	const baseKeys = Object.keys(base);
	const headKeys = Object.keys(head);
	return (
		baseKeys.length === headKeys.length &&
		baseKeys.every(
			(key) => Object.hasOwn(head, key) && jsonEqual(base[key], head[key]),
		)
	);
}

function rootManifestWidens(readRootFile: ReadRootFile | undefined): boolean {
	if (!readRootFile) return true;
	const base = parseRootObject(readRootFile("package.json", "base"));
	const head = parseRootObject(readRootFile("package.json", "head"));
	if (!base || !head) return true;
	const keys = new Set([...Object.keys(base), ...Object.keys(head)]);
	return [...keys].some(
		(key) => key !== "scripts" && !jsonEqual(base[key], head[key]),
	);
}

const rootVerificationScripts = new Set([
	"actions:lint",
	"test:root",
	"test:scripts",
	"typecheck:root",
	"typecheck:skills",
]);

export function onlyRootVerificationScripts(read: ReadRootFile): boolean {
	const before = parseRootObject(read("package.json", "base"));
	const after = parseRootObject(read("package.json", "head"));
	if (!before || !after) return false;
	const base = before.scripts;
	const head = after.scripts;
	if (!isJsonObject(base) || !isJsonObject(head)) return false;
	if (!jsonEqual(replacing(before, "scripts", head), after)) return false;
	const keys = new Set([...Object.keys(base), ...Object.keys(head)]);
	let changed = false;
	for (const key of keys) {
		if (
			tagOf.call(base[key]) !== "[object String]" ||
			tagOf.call(head[key]) !== "[object String]"
		)
			return false;
		if (base[key] === head[key]) continue;
		if (!rootVerificationScripts.has(key)) return false;
		changed = true;
	}
	return changed;
}

function buildDependencies(value: JsonValue | undefined): boolean {
	return (
		Array.isArray(value) &&
		value.every(
			(item) =>
				tagOf.call(item) === "[object String]" && item.endsWith("#build"),
		)
	);
}

function replacing(
	object: JsonObject,
	key: string,
	value: JsonValue,
): JsonObject {
	return { ...object, [key]: value };
}

export function onlyRootTypecheckDependencies(read: ReadRootFile): boolean {
	const base = parseRootObject(read("turbo.json", "base"));
	const head = parseRootObject(read("turbo.json", "head"));
	const key = "//#typecheck:root";
	if (!isJsonObject(base?.tasks) || !isJsonObject(head?.tasks)) return false;
	const before = base.tasks[key];
	const after = head.tasks[key];
	if (!isJsonObject(before) || !isJsonObject(after)) return false;
	const deps = after.dependsOn;
	if (
		!deps ||
		!buildDependencies(before.dependsOn) ||
		!buildDependencies(deps) ||
		jsonEqual(before.dependsOn, deps)
	)
		return false;
	const task = replacing(before, "dependsOn", deps);
	const tasks = replacing(base.tasks, key, task);
	return jsonEqual(replacing(base, "tasks", tasks), head);
}

function turboPackageNames(
	readRootFile: ReadRootFile | undefined,
): readonly string[] | undefined {
	if (!readRootFile) return undefined;
	const base = parseRootObject(readRootFile("turbo.json", "base"));
	const head = parseRootObject(readRootFile("turbo.json", "head"));
	if (!base || !head) return undefined;
	const keys = new Set([...Object.keys(base), ...Object.keys(head)]);
	for (const key of keys) {
		if (key === "tasks") continue;
		if (!jsonEqual(base[key], head[key])) return undefined;
	}
	const baseTasks = base.tasks;
	const headTasks = head.tasks;
	if (jsonEqual(baseTasks, headTasks)) return [];
	if (!isJsonObject(baseTasks) || !isJsonObject(headTasks)) return undefined;
	const packages = new Set<string>();
	const taskKeys = new Set([
		...Object.keys(baseTasks),
		...Object.keys(headTasks),
	]);
	for (const task of taskKeys) {
		if (jsonEqual(baseTasks[task], headTasks[task])) continue;
		if (task.startsWith("//#")) continue;
		const hash = task.indexOf("#");
		if (hash <= 0) return undefined;
		packages.add(task.slice(0, hash));
	}
	return [...packages];
}

let cachedPackageDirs: ReadonlyMap<string, string | undefined> | undefined;

function workspacePackageDir(name: string): string | undefined {
	cachedPackageDirs ??= packageDirsByName();
	return cachedPackageDirs.get(name);
}

/**
 * Tools pinned for the runner image and root scripts that no workspace
 * package task executes. A tool is listed here only after checking that no
 * package build or test runs it; an unlisted tool widens, so a new pin is
 * conservative until someone decides otherwise.
 */
const CI_ONLY_TOOLS: ReadonlySet<string> = new Set([
	"betterleaks",
	"shellcheck",
	"syft",
]);

// A header may carry a comment. One this missed would leave a CI-only block
// open and hide the lines after it.
const TOML_HEADER = /^\s*\[+\s*([^\]]+?)\s*\]+\s*(?:#.*)?$/;
// `tools.syft`, `tools.syft."platforms.linux-x64"`, `tools."aqua:x/y"`. A
// quoted name is taken whole: `tools."syft.plugin"` is not syft.
const LOCK_TOOL = /^tools\.(?:"([^"]+)"|([^."\s]+))\s*(?:\.|$)/;
const TOML_KEY = /^\s*"?([A-Za-z0-9_.:/@-]+)"?\s*=/;

/** mise.toml without the `[tools]` pins of CI-only tools, blank lines dropped. */
function withoutCiOnlyPins(toml: string): string {
	let section = "";
	return toml
		.split("\n")
		.filter((line) => {
			if (line.trim() === "") return false;
			const header = TOML_HEADER.exec(line);
			if (header?.[1] !== undefined) {
				section = header[1];
				return true;
			}
			if (section !== "tools") return true;
			const key = TOML_KEY.exec(line)?.[1];
			return key === undefined || !CI_ONLY_TOOLS.has(key);
		})
		.join("\n");
}

/** mise.lock without the `[[tools.<name>]]` blocks of CI-only tools. */
function withoutCiOnlyLocks(lock: string): string {
	let dropping = false;
	return lock
		.split("\n")
		.filter((line) => {
			if (line.trim() === "") return false;
			const header = TOML_HEADER.exec(line)?.[1];
			if (header !== undefined) {
				const match = LOCK_TOOL.exec(header);
				const tool = match?.[1] ?? match?.[2];
				dropping = tool !== undefined && CI_ONLY_TOOLS.has(tool);
			}
			return !dropping;
		})
		.join("\n");
}

/**
 * Whether a toolchain pin edit can change a workspace package task. False only
 * when base and head are identical once CI-only tools are set aside.
 */
function toolchainIsPackageLaneInput(
	path: "mise.toml" | "mise.lock",
	readRootFile: ReadRootFile | undefined,
): boolean {
	if (!readRootFile) return true;
	const base = readRootFile(path, "base");
	const head = readRootFile(path, "head");
	if (base === undefined || head === undefined) return true;
	const strip = path === "mise.toml" ? withoutCiOnlyPins : withoutCiOnlyLocks;
	return strip(base) !== strip(head);
}

const GLOBAL_INPUTS = [
	/^pnpm-workspace\.yaml$/,
	/^tsconfig[^/]*\.json$/,
	/^biome\.jsonc?$/,
	/^\.npmrc$/,
	/^mise\.toml$/,
	/^\.node-version$/,
	/^vendor\//,
];
/** Lockfile edits invalidate Turbo hashes but must not force a full-workspace PR test sweep when package-scoped paths are also present. */
const LOCKFILE_ONLY_GLOBAL = /^pnpm-lock\.yaml$/;
const PACKAGE_LANE_ROOTS: ReadonlySet<string> = new Set([
	"packages",
	"examples",
	"apps",
	"tools",
]);

export function packageLaneGlobs(
	globs: readonly string[] = readWorkspaceGlobs(),
): readonly string[] {
	return globs.filter((glob) =>
		PACKAGE_LANE_ROOTS.has(glob.split("/")[0] ?? ""),
	);
}

const PACKAGE_LANE_GLOBS = packageLaneGlobs();

const NON_PACKAGE_DIRS: ReadonlySet<string> = new Set([
	"tools/agent-plugins",
	"tools/oxlint",
	"tools/pins",
]);

const NON_PACKAGE_OWNERS: ReadonlyMap<string, string> = new Map([
	["apps/agent-plugin", "apps/cli"],
]);

type PackageLane =
	| { readonly kind: "package"; readonly dir: string }
	| { readonly kind: "outside" }
	| { readonly kind: "widen"; readonly reason: string };

function packageLaneOf(
	path: string,
	exists: (path: string) => boolean,
	globs: readonly string[],
): PackageLane {
	const segments = path.split("/").slice(0, -1);
	let crossedContainer = false;
	for (let length = segments.length; length > 0; length--) {
		const dir = segments.slice(0, length).join("/");
		if (isWorkspaceContainer(dir, globs)) {
			crossedContainer ||= length > 1 || matchesWorkspaceGlob(dir, globs);
			continue;
		}
		if (!matchesWorkspaceGlob(dir, globs)) continue;
		if (exists(`${dir}/package.json`)) return { kind: "package", dir };
		if (NON_PACKAGE_DIRS.has(dir)) return { kind: "outside" };
		const owner = NON_PACKAGE_OWNERS.get(dir);
		if (owner !== undefined && exists(`${owner}/package.json`))
			return { kind: "package", dir: owner };
		return { kind: "widen", reason: `${dir} removed or not a package` };
	}
	return crossedContainer
		? { kind: "widen", reason: `${path} is not inside a package` }
		: { kind: "outside" };
}

export function affectedLanes(
	paths: readonly string[],
	exists: (dir: string) => boolean = existsSync,
	globs: readonly string[] = PACKAGE_LANE_GLOBS,
	readRootFile?: ReadRootFile,
): AffectedLanes {
	const changed = paths
		.map((path) => path.trim())
		.filter((path) => path !== "");
	if (changed.length === 0)
		return { mode: "all", reason: "empty diff (base unresolved?)" };
	const dirs = new Set<string>();
	const turboPackages = new Set<string>();
	let lockfileChanged = false;
	for (const path of changed) {
		if (path.split("/").some((part) => part === ".." || part === "."))
			return { mode: "all", reason: `unnormalised path: ${path}` };
		const lane = packageLaneOf(path, exists, globs);
		if (lane.kind === "widen") return { mode: "all", reason: lane.reason };
		if (lane.kind === "package") {
			dirs.add(lane.dir);
			continue;
		}
		if (path === "package.json" && rootManifestWidens(readRootFile))
			return { mode: "all", reason: `workspace-wide input changed: ${path}` };
		if (path === "turbo.json") {
			const names = turboPackageNames(readRootFile);
			if (names === undefined)
				return { mode: "all", reason: `workspace-wide input changed: ${path}` };
			for (const name of names) turboPackages.add(name);
			continue;
		}
		if (
			path === "mise.toml" &&
			!toolchainIsPackageLaneInput(path, readRootFile)
		)
			continue;
		if (GLOBAL_INPUTS.some((pattern) => pattern.test(path)))
			return { mode: "all", reason: `workspace-wide input changed: ${path}` };
		if (LOCKFILE_ONLY_GLOBAL.test(path)) {
			lockfileChanged = true;
		}
	}
	for (const name of [...turboPackages].sort()) {
		const dir = workspacePackageDir(name);
		if (dir === undefined)
			return {
				mode: "all",
				reason: `turbo.json task names a package outside the workspace: ${name}`,
			};
		if (!exists(`${dir}/package.json`))
			return { mode: "all", reason: `${dir} removed or not a package` };
		dirs.add(dir);
	}
	if (dirs.size === 0) {
		if (lockfileChanged)
			return { mode: "all", reason: "pnpm-lock.yaml changed" };
		return { mode: "skip", reason: "no package-lane inputs changed" };
	}
	return {
		mode: "filtered",
		filters: [...dirs].sort().map((dir) => `--filter=./${dir}`),
	};
}

export type MainGateScope =
	| { readonly mode: "repo-wide"; readonly reason: string }
	| { readonly mode: "affected" };

const CI_INPUTS = /^mise\.lock$/;

/**
 * Whether Main full gate runs every gate (`check:all`) or only the affected ones
 * (`agent:check --base=<previous main commit>`). Repo-wide for behavior-changing
 * root config, globalDependencies edits, the lockfile and toolchain pins a
 * workspace task runs; affected for everything else, including a pin of a
 * CI-only tool.
 * Workflow and action files are affected-only: the PR and merge-group runs
 * already executed the changed workflow, agent:check selects the automation
 * lanes for `.github/`, and the weekly schedule still runs the whole sweep.
 */
export function mainGateScope(
	paths: readonly string[],
	exists: (dir: string) => boolean = existsSync,
	readRootFile?: ReadRootFile,
): MainGateScope {
	const ci = paths
		.map((path) => path.trim())
		.find(
			(path) =>
				CI_INPUTS.test(path) &&
				toolchainIsPackageLaneInput("mise.lock", readRootFile),
		);
	if (ci) return { mode: "repo-wide", reason: `CI input changed: ${ci}` };
	const lanes = affectedLanes(paths, exists, PACKAGE_LANE_GLOBS, readRootFile);
	return lanes.mode === "all"
		? { mode: "repo-wide", reason: lanes.reason }
		: { mode: "affected" };
}

/**
 * Root-config reader for CLI callers: base contents come from the merge
 * base with `baseRef`, head contents from the working tree.
 */
export function cliRootFileReader(baseRef: string): ReadRootFile {
	let cached: ReadRootFile | undefined;
	return (path, side) => {
		if (cached === undefined) {
			let mergeBase = baseRef;
			try {
				mergeBase = execFileSync("git", ["merge-base", baseRef, "HEAD"], {
					encoding: "utf8",
					stdio: ["ignore", "pipe", "ignore"],
				}).trim();
			} catch {
				mergeBase = baseRef;
			}
			cached = diffRootFileReader(mergeBase || baseRef);
		}
		return cached(path, side);
	};
}

export function diffRootFileReader(base: string): ReadRootFile {
	return (path, side) => {
		// An empty ref would make `git show :path` read the index, which
		// matches a clean tree and would narrow. No base means widen.
		if (side === "base" && base === "") return undefined;
		try {
			return side === "head"
				? readFileSync(new URL(`../../${path}`, import.meta.url), "utf8")
				: execFileSync("git", ["show", `${base}:${path}`], {
						encoding: "utf8",
						stdio: ["ignore", "pipe", "ignore"],
					});
		} catch {
			return undefined;
		}
	};
}

type CheckTask = Readonly<{
	dependencies?: readonly string[] | undefined;
	taskId: string;
	task: string;
	directory: string;
	command: string;
}>;

export function remainingChecks(
	tasks: readonly CheckTask[],
	{
		rootLint,
		workspaceSuites,
	}: { rootLint: boolean; workspaceSuites: ReadonlySet<string> },
	manifest: (directory: string) => Record<string, string>,
): string[] {
	if (
		!Array.isArray(tasks) ||
		!tasks.length ||
		tasks.some(
			(t) =>
				!t.taskId ||
				!t.task ||
				!t.command ||
				(t.task === "lint" &&
					t.command === "<NONEXISTENT>" &&
					t.dependencies?.length !== 0),
		)
	)
		return ["lint", "test:unit"];
	const remaining: string[] = [];
	if (!workspaceSuites.size) remaining.push("test:unit");
	if (!rootLint) remaining.push("lint");
	for (const task of tasks) {
		if (task.command === "<NONEXISTENT>") continue;
		if (task.task === "lint" && rootLint) {
			const scripts = manifest(task.directory);
			const entry = posix.relative(task.directory, "scripts/checks/lint.mts");
			const wrapper = `${entry} --engine=biome --here`;
			if (
				task.dependencies?.length === 0 &&
				!scripts.prelint &&
				!scripts.postlint &&
				scripts.lint === task.command &&
				(task.command ===
					`node --experimental-strip-types --no-warnings ${wrapper}` ||
					task.command === `node --experimental-strip-types ${wrapper}`)
			)
				continue;
			remaining.push(task.taskId);
			continue;
		}
		if (task.task !== "test:unit" || !workspaceSuites.size) continue;
		const name = task.taskId.split("#")[0] ?? "";
		if (
			workspaceSuites.has(name) &&
			task.command.startsWith("vitest run ") &&
			name !== "@hobo/data-wasm-sqlite"
		) {
			const scripts = manifest(task.directory);
			if (
				scripts.test === task.command &&
				scripts["test:unit"] === task.command &&
				!scripts["pretest:unit"] &&
				!scripts["posttest:unit"]
			)
				continue;
		}
		remaining.push(task.taskId);
	}
	return remaining;
}

if (import.meta.url === `file://${process.argv[1]}`) {
	const baseArgument = process.argv.find((argument) =>
		argument.startsWith("--base="),
	);
	const readRootFile =
		baseArgument === undefined
			? undefined
			: cliRootFileReader(baseArgument.slice("--base=".length));
	const input = await new Promise<string>((resolve, reject) => {
		let text = "";
		process.stdin.setEncoding("utf8");
		process.stdin.on("data", (chunk: string) => {
			text += chunk;
		});
		process.stdin.on("end", () => resolve(text));
		process.stdin.on("error", reject);
	});
	if (process.argv.includes("--remaining-checks")) {
		const workspaceSuites = new Set(
			(process.env.HOBO_WORKSPACE_SUITES ?? "").split(" ").filter(Boolean),
		);
		const rootLint =
			process.env.HOBO_PR_ROOT_LINT === "1" &&
			JSON.parse(readFileSync("package.json", "utf8")).scripts?.["lint:all"] ===
				"NODE_COMPILE_CACHE=node_modules/.cache/node-compile-cache node --experimental-strip-types --no-warnings scripts/checks/lint.mts";
		const ids = remainingChecks(
			JSON.parse(input).tasks,
			{ rootLint, workspaceSuites },
			(dir) => JSON.parse(readFileSync(`${dir}/package.json`, "utf8")).scripts,
		);
		for (const id of ids) console.log(id);
	} else if (process.argv.includes("--main-gate")) {
		const scope = mainGateScope(input.split("\n"), existsSync, readRootFile);
		if (scope.mode === "repo-wide")
			console.error(`affected-lanes: repo-wide (${scope.reason})`);
		process.stdout.write(`${scope.mode}\n`);
		process.exit(0);
	} else {
		const lanes = affectedLanes(
			input.split("\n"),
			existsSync,
			PACKAGE_LANE_GLOBS,
			readRootFile,
		);
		if (lanes.mode === "filtered") {
			process.stdout.write(`${lanes.filters.join("\n")}\n`);
		} else {
			console.error(`affected-lanes: ${lanes.mode} (${lanes.reason})`);
			if (lanes.mode === "all") process.stdout.write("--filter=*\n");
		}
	}
}
