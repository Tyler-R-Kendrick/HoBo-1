import { spawn, spawnSync } from "node:child_process";
import {
	accessSync,
	appendFileSync,
	closeSync,
	constants,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeSync,
} from "node:fs";
import { availableParallelism, tmpdir, totalmem } from "node:os";
import { dirname, isAbsolute, join, posix } from "node:path";
import process from "node:process";
import { buildWorkspace } from "../dev/build-workspace.mts";
import {
	isManualVerificationTest,
	isManualVerificationWorkspace,
	isProviderTestInput,
	isWorkspaceModelInput,
	manualVerificationWorkspaces,
} from "../lib/manual-verification-tests.mts";
import { readStdin } from "../lib/read-stdin.mts";
import {
	affectedLanes,
	cliRootFileReader,
	type ReadRootFile,
} from "./affected-lanes.mts";
import { readWorkspaces, type Workspace } from "./job-scope.mts";
import { spawnTurbo, workspaceTurbo } from "./turbo-invoke.mts";
import {
	buildsCliWorkspace,
	commandTestSeconds,
	loadWorkspaceDurations,
	type WorkspaceDurationTable,
	workspaceTestSeconds,
} from "./workspace-test-durations.mts";

export type Repo = Readonly<{
	files: ReadonlySet<string>;
	read: (path: string) => string | undefined;
	readBase?: (path: string) => string | undefined;
	workspaces: readonly Workspace[];
	laneGlobs?: readonly string[];
}>;

export type TestPlan =
	| { readonly mode: "all"; readonly reason: string }
	| {
			readonly mode: "scoped";
			readonly full: readonly string[];
			readonly subsets: ReadonlyMap<string, readonly string[]>;
			readonly vitestShards?:
				| ReadonlyMap<string, VitestShardSlices>
				| undefined;
			readonly skipped: readonly string[];
	  };

export type VitestShardSlices = Readonly<{
	count: number;
	indexes: readonly number[];
}>;

export function planUnits(
	plan: TestPlan,
	workspaces: readonly Workspace[],
): string[] {
	const full =
		plan.mode === "all"
			? [...new Set(workspaces.map((ws) => ws.dir))]
			: [...plan.full];
	const subsets =
		plan.mode === "all" ? new Map<string, readonly string[]>() : plan.subsets;
	const sliced =
		plan.mode === "all"
			? new Map<string, VitestShardSlices>()
			: plan.vitestShards;
	const wholeDirs = new Set(full);
	if (
		[...subsets.keys()].some(
			(dir) => wholeDirs.has(dir) || sliced?.has(dir) === true,
		)
	)
		throw new Error("workspace cannot be both a whole suite and a subset");
	return [
		...new Set([...full, ...subsets.keys(), ...(sliced?.keys() ?? [])]),
	].sort();
}

export function testWorkspaceUnits(
	plan: TestPlan,
	workspaces: readonly Workspace[],
	graph: TestGraph = turboTestGraph,
): string[] {
	if (plan.mode !== "all") return planUnits(plan, workspaces);
	const workspaceDirs = new Set(workspaces.map((ws) => ws.dir));
	const tests = graph([]).filter((task) => task.task === "test");
	const dirs = tests
		.map((task) => task.directory)
		.filter((dir) => workspaceDirs.has(dir));
	if (
		tests.length === 0 ||
		tests.some((task) => !workspaceDirs.has(task.directory))
	)
		throw new Error("repo-wide test graph includes an undiscovered workspace");
	return [...new Set(dirs)]
		.filter((dir) => !isManualVerificationWorkspace(dir))
		.sort();
}

function countPackageTestFiles(repo: Repo, packageDir: string): number {
	const testFile = /\.(?:test|spec)\.(?:[cm]?[jt]s|[jt]sx)$/;
	let count = 0;
	for (const path of repo.files) {
		if (!path.startsWith(`${packageDir}/`)) continue;
		if (!testFile.test(path)) continue;
		if (/(?:^|\/)(?:node_modules|dist)\//.test(path)) continue;
		count += 1;
	}
	return count;
}

export function planUnitLoadSeconds(
	plan: TestPlan,
	unit: string,
	repo?: Repo,
	durations: WorkspaceDurationTable = loadWorkspaceDurations(),
): number {
	const packageSeconds = workspaceTestSeconds(unit, durations);
	if (plan.mode === "all") return packageSeconds;
	if (plan.full.includes(unit)) return packageSeconds;
	const subset = plan.subsets.get(unit);
	if (!subset || subset.length === 0 || repo === undefined)
		return packageSeconds;
	const totalFiles = countPackageTestFiles(repo, unit);
	if (totalFiles <= subset.length) return packageSeconds;
	const proportional = (packageSeconds * subset.length) / totalFiles;
	if (unit === COMMANDS || unit === CODEGEN || unit === "apps/cli") {
		const weights = commandTestSeconds(unit);
		const seconds = subset.reduce(
			(total, file) => total + (weights.get(file) ?? 0.2),
			0,
		);
		return Math.min(
			packageSeconds,
			Math.max(
				durations.defaultSeconds,
				seconds,
				unit === "apps/cli" ? proportional : 0,
			),
		);
	}
	return Math.max(durations.defaultSeconds, proportional);
}

const APP_BUILD = "packages/internal/core/app-build";
const CODEGEN = "packages/internal/core/codegen";
const COMMANDS = "packages/internal/core/commands";
const CLI_PACKAGES = new Set([
	APP_BUILD,
	CODEGEN,
	COMMANDS,
	"packages/internal/core/cli-shell",
	"packages/internal/core/app-loader",
	"packages/internal/core/app-scaffold",
	"packages/internal/core/deployment-client",
]);
const RIVET_IAC = "packages/internal/providers/iac/alchemy-rivet";
const PROVIDER = "packages/internal/providers/ci/gh-actions";
const shardConfigs = new Map([
	[PROVIDER, "../../../../../scripts/ci/actions-vitest-shard.config.ts"],
	[COMMANDS, "../../../scripts/ci/commands-vitest-shard.config.ts"],
	["apps/cli", "../../scripts/ci/cli-vitest-shard.config.ts"],
	[RIVET_IAC, "../../../../scripts/ci/rivet-vitest-shard.config.ts"],
]);

export const VITEST_SHARDABLE_PACKAGES: ReadonlySet<string> = new Set([
	PROVIDER,
	"apps/cli",
	"packages/internal/cd/core",
	COMMANDS,
	CODEGEN,
	RIVET_IAC,
]);

export const VITEST_SHARD_TARGET_SECONDS = 45;

export const MAX_VITEST_SHARDS_PER_PACKAGE = 4;

export function vitestShardCountForWeight(
	seconds: number,
	shardable: boolean,
): number {
	if (!shardable || seconds <= VITEST_SHARD_TARGET_SECONDS) return 1;
	return Math.min(
		MAX_VITEST_SHARDS_PER_PACKAGE,
		Math.ceil(seconds / VITEST_SHARD_TARGET_SECONDS),
	);
}

export function vitestShardsForUnit(
	plan: TestPlan,
	dir: string,
	durations: WorkspaceDurationTable = loadWorkspaceDurations(),
	repo?: Repo,
): number {
	if (!VITEST_SHARDABLE_PACKAGES.has(dir)) return 1;
	if (repo !== undefined) {
		const manifest = parseManifest(repo.read(`${dir}/package.json`));
		const scripts = manifest?.scripts;
		const test = isObject(scripts) ? scripts.test : undefined;
		if (!isString(test) || !PLAIN_VITEST.test(test.trim())) return 1;
	}
	const count = vitestShardCountForWeight(
		dir === COMMANDS || dir === CODEGEN
			? workspaceTestSeconds(dir, durations)
			: planUnitLoadSeconds(plan, dir, repo, durations),
		true,
	);
	const subset = plan.mode === "scoped" ? plan.subsets.get(dir) : undefined;
	return subset === undefined
		? count
		: Math.min(count, Math.max(1, subset.length));
}

const SHARD_UNIT_SEPARATOR = "\u0000";

export function formatVitestShardUnit(
	dir: string,
	index: number,
	count: number,
): string {
	return `${dir}${SHARD_UNIT_SEPARATOR}${index}/${count}`;
}

export type ParsedVitestShardUnit = Readonly<{
	dir: string;
	slice?: VitestShardSlice;
}>;

export type VitestShardSlice = Readonly<{ index: number; count: number }>;

export function parseVitestShardUnit(unit: string): ParsedVitestShardUnit {
	const separator = unit.indexOf(SHARD_UNIT_SEPARATOR);
	if (separator < 0) return { dir: unit };
	const dir = unit.slice(0, separator);
	const match = /^(\d+)\/(\d+)$/u.exec(unit.slice(separator + 1));
	if (!match) return { dir: unit };
	return {
		dir,
		slice: { index: Number(match[1]), count: Number(match[2]) },
	};
}

export function expandShardUnits(
	plan: TestPlan,
	units: readonly string[],
	durations: WorkspaceDurationTable = loadWorkspaceDurations(),
	repo?: Repo,
): string[] {
	const expanded: string[] = [];
	for (const dir of units) {
		const count = vitestShardsForUnit(plan, dir, durations, repo);
		for (let index = 0; index < count; index++)
			expanded.push(
				count === 1 ? dir : formatVitestShardUnit(dir, index, count),
			);
	}
	return expanded;
}

export function maxVitestShardCount(
	plan: TestPlan,
	durations: WorkspaceDurationTable = loadWorkspaceDurations(),
	repo?: Repo,
	units?: readonly string[],
): number {
	const base = units ?? (plan.mode === "all" ? [] : [...plan.full]);
	const dirs = base.map((unit) => parseVitestShardUnit(unit).dir);
	return Math.max(
		1,
		...dirs.map((dir) => vitestShardsForUnit(plan, dir, durations, repo)),
	);
}

export function shardUnitSeconds(
	plan: TestPlan,
	unit: string,
	repo: Repo | undefined,
	durations: WorkspaceDurationTable,
): number {
	const { dir, slice } = parseVitestShardUnit(unit);
	const seconds = planUnitLoadSeconds(plan, dir, repo, durations);
	return slice ? seconds / slice.count : seconds;
}

export function partitionUnitsByWeight(
	units: readonly string[],
	durations: WorkspaceDurationTable,
	count: number,
	weightFor?: (unit: string) => number,
): readonly (readonly string[])[] {
	if (count < 1 || count > 64) throw new Error("invalid workspace test shard");
	const weight =
		weightFor ?? ((unit: string) => workspaceTestSeconds(unit, durations));
	const shards: Array<{ load: number; units: string[] }> = Array.from(
		{ length: count },
		() => ({
			load: 0,
			units: [],
		}),
	);
	const sorted = [...units].sort((a, b) => weight(b) - weight(a));
	for (const unit of sorted) {
		const unitWeight = weight(unit);
		let targetIdx = 0;
		for (let index = 1; index < shards.length; index++) {
			const shard = shards[index];
			const best = shards[targetIdx];
			if (shard && best && shard.load < best.load) targetIdx = index;
		}
		const target = shards[targetIdx];
		if (!target) throw new Error("partitionUnitsByWeight: empty shard set");
		target.units.push(unit);
		target.load += unitWeight;
	}
	return shards.map((shard) => shard.units);
}

export function shardLoadSpreadSeconds(
	units: readonly string[],
	durations: WorkspaceDurationTable,
	count: number,
	weightFor?: (unit: string) => number,
): number {
	const weight =
		weightFor ?? ((unit: string) => workspaceTestSeconds(unit, durations));
	const parts = partitionUnitsByWeight(units, durations, count, weight);
	const loads = parts.map((part) =>
		part.reduce((sum, dir) => sum + weight(dir), 0),
	);
	if (loads.length === 0) return 0;
	return Math.max(...loads) - Math.min(...loads);
}

export function maxShardLoadSeconds(
	units: readonly string[],
	durations: WorkspaceDurationTable,
	count: number,
	weightFor?: (unit: string) => number,
): number {
	const weight =
		weightFor ?? ((unit: string) => workspaceTestSeconds(unit, durations));
	const parts = partitionUnitsByWeight(units, durations, count, weight);
	return Math.max(
		0,
		...parts.map((part) => part.reduce((sum, dir) => sum + weight(dir), 0)),
	);
}

export function shardTestPlan(
	plan: TestPlan,
	workspaces: readonly Workspace[],
	index: number,
	count: number,
	durations: WorkspaceDurationTable = loadWorkspaceDurations(),
	graph: TestGraph = turboTestGraph,
	repo?: Repo,
): TestPlan {
	const [shard] = shardTestPlans(
		plan,
		workspaces,
		[index],
		count,
		durations,
		graph,
		repo,
	);
	if (!shard) throw new Error("invalid workspace test shard");
	return shard;
}

function balanceCliSlices(
	units: readonly string[],
	plan: TestPlan,
	count: number,
	durations: WorkspaceDurationTable,
	repo: Repo | undefined,
	paired: boolean,
) {
	const cli = "apps/cli";
	const weights = new Map(
		units.map((unit) => [unit, shardUnitSeconds(plan, unit, repo, durations)]),
	);
	const weight = (unit: string) =>
		weights.get(unit) ?? durations.defaultSeconds;
	const partition = (items: readonly string[]) =>
		partitionUnitsByWeight(items, durations, count, weight);
	let parts = partition(units);
	if (
		!paired ||
		![4, 6, 8].includes(count) ||
		!repo ||
		!units.includes(
			formatVitestShardUnit(cli, 0, MAX_VITEST_SHARDS_PER_PACKAGE),
		)
	)
		return parts;
	const files =
		(plan.mode === "scoped" ? plan.subsets.get(cli)?.length : undefined) ??
		countPackageTestFiles(repo, cli);
	const seconds = planUnitLoadSeconds(plan, cli, repo, durations);
	if (
		files < 6 ||
		seconds <= VITEST_SHARD_TARGET_SECONDS * MAX_VITEST_SHARDS_PER_PACKAGE
	)
		return parts;
	const longestWorker = (shards: readonly (readonly string[])[]) =>
		Math.max(
			...shards
				.slice(0, count / 2)
				.map((part, i) =>
					maxShardLoadSeconds(
						[...part, ...(shards[count - 1 - i] ?? [])],
						durations,
						4,
						weight,
					),
				),
		);
	const other = units.filter((unit) => parseVitestShardUnit(unit).dir !== cli);
	let peak = longestWorker(parts);
	for (const slices of [6, 8]) {
		if (slices > files) continue;
		const startup = 8 * (slices - MAX_VITEST_SHARDS_PER_PACKAGE);
		const split = Array.from({ length: slices }, (_, i) =>
			formatVitestShardUnit(cli, i, slices),
		);
		for (const unit of split) weights.set(unit, (seconds + startup) / slices);
		const candidate = partition([...other, ...split]);
		const next = longestWorker(candidate);
		if (next + 10 <= peak) {
			peak = next;
			parts = candidate;
		}
	}
	return parts;
}

function shardTestPlans(
	plan: TestPlan,
	workspaces: readonly Workspace[],
	indexes: readonly number[],
	count: number,
	durations: WorkspaceDurationTable,
	graph: TestGraph,
	repo?: Repo,
	paired = true,
): TestPlan[] {
	if (
		!Number.isSafeInteger(count) ||
		count < 1 ||
		count > 64 ||
		indexes.some(
			(index) => !Number.isSafeInteger(index) || index < 0 || index >= count,
		)
	)
		throw new Error("invalid workspace test shard");
	const dirs = testWorkspaceUnits(plan, workspaces, graph);
	const units = expandShardUnits(plan, dirs, durations, repo);
	const parts = balanceCliSlices(units, plan, count, durations, repo, paired);
	return indexes.map((index) =>
		selectTestShard(plan, dirs, parts[index] ?? []),
	);
}

function selectTestShard(
	plan: TestPlan,
	dirs: readonly string[],
	selected: readonly string[],
): TestPlan {
	const sliced = new Map<string, { count: number; indexes: number[] }>();
	const selectedDirs = new Set<string>();
	for (const unit of selected) {
		const { dir, slice } = parseVitestShardUnit(unit);
		selectedDirs.add(dir);
		if (!slice) continue;
		const entry = sliced.get(dir) ?? { count: slice.count, indexes: [] };
		if (entry.count !== slice.count)
			throw new Error(`inconsistent vitest shard count for ${dir}`);
		entry.indexes.push(slice.index);
		sliced.set(dir, entry);
	}
	const baseFull = plan.mode === "all" ? dirs : [...plan.full];
	const subsets =
		plan.mode === "all" ? new Map<string, readonly string[]>() : plan.subsets;
	const sortedSlices =
		sliced.size > 0
			? new Map(
					[...sliced]
						.sort(([a], [b]) => a.localeCompare(b))
						.map(([dir, entry]) => [
							dir,
							{
								count: entry.count,
								indexes: [...entry.indexes].sort((a, b) => a - b),
							},
						]),
				)
			: undefined;
	return {
		mode: "scoped",
		full: baseFull.filter((dir) => selectedDirs.has(dir) && !sliced.has(dir)),
		vitestShards: sortedSlices,
		subsets: new Map([...subsets].filter(([dir]) => selectedDirs.has(dir))),
		skipped: [],
	};
}

const SUITES_PER_SHARD = 4;

export function planShardCountBalanced(
	plan: TestPlan,
	workspaces: readonly Workspace[],
	max: number,
	targetSeconds: number,
	durations: WorkspaceDurationTable = loadWorkspaceDurations(),
	graph: TestGraph = turboTestGraph,
	repo?: Repo,
	maxSpreadSeconds = MAIN_WORKSPACE_SHARD_MAX_SPREAD_SECONDS,
): number {
	if (!Number.isSafeInteger(max) || max < 1 || max > 64)
		throw new Error("invalid workspace test shard");
	if (!(targetSeconds > 0)) throw new Error("invalid workspace shard target");
	const units = expandShardUnits(
		plan,
		testWorkspaceUnits(plan, workspaces, graph),
		durations,
		repo,
	);
	if (units.length === 0) return 1;
	const weightFor = (unit: string) =>
		shardUnitSeconds(plan, unit, repo, durations);
	let count = 1;
	const fits = (shards: number) => {
		if (
			maxShardLoadSeconds(units, durations, shards, weightFor) > targetSeconds
		)
			return false;
		if (
			shardLoadSpreadSeconds(units, durations, shards, weightFor) >
			maxSpreadSeconds
		)
			return false;
		return true;
	};
	const available = Math.min(max, units.length);
	while (count < available) {
		if (fits(count)) return count;
		count += 1;
	}
	return available;
}

export function planShardCount(
	plan: TestPlan,
	max: number,
	options?: Readonly<{
		targetSeconds?: number;
		workspaces?: readonly Workspace[];
		durations?: WorkspaceDurationTable;
		repo?: Repo;
	}>,
): number {
	if (!Number.isSafeInteger(max) || max < 1 || max > 64)
		throw new Error("invalid workspace test shard");
	const target = options?.targetSeconds;
	if (target !== undefined) {
		return planShardCountBalanced(
			plan,
			options?.workspaces ?? readWorkspaces(),
			max,
			target,
			options?.durations,
			turboTestGraph,
			options?.repo,
		);
	}
	if (plan.mode === "all") return max;
	const durations = options?.durations ?? loadWorkspaceDurations();
	const units = expandShardUnits(
		plan,
		[...plan.full, ...plan.subsets.keys()],
		durations,
		options?.repo,
	);
	const slices = maxVitestShardCount(plan, durations, options?.repo, units);
	return Math.min(
		max,
		Math.max(1, Math.ceil(units.length / SUITES_PER_SHARD), slices),
	);
}

export const MAIN_WORKSPACE_SHARD_TARGET_SECONDS = 180;

export const MAIN_WORKSPACE_COLD_CACHE_PATH_THRESHOLD = 40;
export const MAIN_WORKSPACE_COLD_CACHE_DURATION_SCALE = 2;

export function scaleWorkspaceDurations(
	table: WorkspaceDurationTable,
	factor: number,
): WorkspaceDurationTable {
	if (!(factor > 1)) return table;
	const seconds = new Map<string, number>();
	for (const [dir, value] of table.seconds) seconds.set(dir, value * factor);
	return { defaultSeconds: table.defaultSeconds * factor, seconds };
}

export const MAIN_WORKSPACE_SHARD_BUDGET_SECONDS = 12 * 60;
export const MAX_MAIN_WORKSPACE_SHARDS = 16;

export const MAIN_WORKSPACE_SHARD_MAX_SPREAD_SECONDS = 10;

export type MainWorkspaceShardPlan = Readonly<{
	count: number;
	parallelCap: number;
	peakShardSeconds: number;
}>;

export function minimumScopedShardCount(
	plan: TestPlan,
	parallelCap: number,
): number {
	if (plan.mode !== "scoped") return 1;
	const units = plan.full.length + plan.subsets.size;
	if (units <= 3) return 1;
	return Math.min(parallelCap, Math.max(2, Math.ceil(units / 2)));
}

export function planMainWorkspaceShardCount(
	plan: TestPlan,
	parallelCap: number,
	options?: Readonly<{
		targetSeconds?: number;
		workspaces?: readonly Workspace[];
		durations?: WorkspaceDurationTable;
		repo?: Repo;
		maxSpreadSeconds?: number;
	}>,
): MainWorkspaceShardPlan {
	if (!Number.isSafeInteger(parallelCap) || parallelCap < 1 || parallelCap > 64)
		throw new Error("invalid main workspace parallel cap");
	const workspaces = options?.workspaces ?? readWorkspaces();
	const durations = options?.durations ?? loadWorkspaceDurations();
	const repo = options?.repo ?? readRepo();
	const targetSeconds =
		options?.targetSeconds ?? MAIN_WORKSPACE_SHARD_TARGET_SECONDS;
	const maxSpreadSeconds =
		options?.maxSpreadSeconds ?? MAIN_WORKSPACE_SHARD_MAX_SPREAD_SECONDS;
	let count = planShardCountBalanced(
		plan,
		workspaces,
		parallelCap,
		targetSeconds,
		durations,
		turboTestGraph,
		repo,
		maxSpreadSeconds,
	);
	count = Math.max(count, minimumScopedShardCount(plan, parallelCap));
	const units = expandShardUnits(
		plan,
		testWorkspaceUnits(plan, workspaces),
		durations,
		repo,
	);
	const weightFor = (unit: string) =>
		shardUnitSeconds(plan, unit, repo, durations);
	const peakAt = (shards: number) =>
		maxShardLoadSeconds(units, durations, shards, weightFor);
	let peak = peakAt(count);
	while (
		count < MAX_MAIN_WORKSPACE_SHARDS &&
		peak > MAIN_WORKSPACE_SHARD_BUDGET_SECONDS
	) {
		const next = peakAt(count + 1);
		if (next >= peak) break;
		count += 1;
		peak = next;
	}
	return { count, parallelCap, peakShardSeconds: peak };
}

type Json =
	| string
	| number
	| boolean
	| null
	| readonly Json[]
	| { readonly [key: string]: Json };
type JsonObject = { readonly [key: string]: Json };

const tag = (value: Json | undefined): string =>
	Object.prototype.toString.call(value);
function isObject(value: Json | undefined): value is JsonObject {
	return tag(value) === "[object Object]";
}
function isList(value: Json | undefined): value is readonly Json[] {
	return tag(value) === "[object Array]";
}
function isString(value: Json | undefined): value is string {
	return tag(value) === "[object String]";
}

const CODE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const TEST_FILE = /\.(?:test|spec)\.(?:[cm]?[jt]s|[jt]sx)$/;
const CONFORMANCE_HELPER =
	/^packages\/internal\/testing\/conformance\/test\/(?:cloud-declarations|cloud-redaction|default-yard|resolver-conformance|stack-fixture|yard-event-fold)\.ts$/u;
const TEST_SIDE =
	/(?:^|\/)(?:test|tests|e2e|__tests__)\/|\.(?:test|spec)\.[^/]+$/;
const RUNNER_README = `${PROVIDER}/deploy/ci-runner/README.md`;
const PUBLISHER = `${PROVIDER}/deploy/ci-runner/deps/publish-deps.sh`;
export function isIntegrationTest(path: string): boolean {
	return /^tools\/(?:control-plane-integration|provider-conformance|provider-planning|rivet-composition|service-emulators)\/test\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_.-]+\.test\.ts$/u.test(
		path,
	);
}

function privatePackageInput(path: string): boolean {
	if (path === PUBLISHER || path === RUNNER_README) return true;
	return (
		/^packages\/internal\/core\/(?:app-build|app-loader|app-scaffold|cli-shell|commands|codegen|deployment-client)\/test\/[^/]+\.test\.ts$/u.test(
			path,
		) ||
		/^tools\/rivet-composition\/test\/fixtures\/(?:matrix|storage)-main\.mjs$/u.test(
			path,
		) ||
		/^(?:apps\/cli|packages\/internal\/providers\/cloud\/vercel)\/test\/.*\.test\.ts$/u.test(
			path,
		) ||
		/^apps\/cli\/test\/support\/(?:cd-fakes|fleet-fakes|json-fixture|remote-broker-fixtures)\.ts$/u.test(
			path,
		) ||
		isIntegrationTest(path) ||
		isProviderTestInput(path)
	);
}
const PLAIN_VITEST =
	/^(?:(?:pnpm run (?:build|build:verify-generated)|(?:tsc|tsrs) --noEmit -p [\w./-]+) && )?vitest run(?: [^;&|`$<>]*)?$/u;
const TYPECHECK_ONLY_CONFIG =
	/^(?:tsc|tsrs) --noEmit (?:-p|--project) [\w./-]+$/u;
const STATIC_IMPORT =
	/\b(?:import|export)\s+(?:type\s+)?(?:[^'";]*?\s+from\s+)?["']([^"'\n]+)["']/g;
const DYNAMIC_IMPORT = /\bimport\s*\(\s*(?:(["'])([^"'\n]+)\1\s*\))?/g;
const RESOLVE_CALL = /(?<!\bpath\.)\bresolve\(\s*["']([^"'\n]+)["']\s*\)/g;
const PATH_LITERAL =
	/["'`]((?:\.\.?\/|packages\/|apps\/|tools\/|examples\/)[^"'`\n$]*)["'`]/g;
const BARE_DIR = /^\.\.?\/$/;
const TSCONFIG = /(?:[\w.-]+\/)*tsconfig(?:\.[\w-]+)?\.json\b/g;
const EXTENDS = /"extends"\s*:\s*(\[[^\]]*\]|"[^"\n]*")/;
const BUNDLERS = ["tsup", "vite"];
const CONFIG_EXTENSIONS = ["ts", "mts", "js", "mjs", "cjs"];

const STRING_TEST_ARGUMENT =
	/\.(?:startsWith|endsWith|includes|replace|replaceAll)\(\s*$/;
const COMPARED_TO = /[!=]==?\s*$/;
const COMPARED_WITH = /^\s*[!=]==?/;
const CASE_LABEL = /\bcase\s+$/;

function isStringTest(
	text: string,
	match: RegExpExecArray | RegExpMatchArray,
): boolean {
	const start = match.index ?? 0;
	const end = start + match[0].length;
	const from = text.lastIndexOf("\n", Math.max(0, start - 200)) + 1;
	const before = text
		.slice(from, start)
		.split("\n")
		.map(withoutTrailingComment)
		.join("\n");
	const after = text.slice(end, end + 200).replace(/^\s*\/\/.*\n/, "");
	return (
		STRING_TEST_ARGUMENT.test(before) ||
		COMPARED_TO.test(before) ||
		COMPARED_WITH.test(after) ||
		(CASE_LABEL.test(before) && /^\s*:/.test(after))
	);
}

function withoutTrailingComment(line: string): string {
	let quote = "";
	for (let index = 0; index < line.length; index++) {
		const char = line[index];
		if (quote !== "") {
			if (char === "\\") index++;
			else if (char === quote) quote = "";
		} else if (char === '"' || char === "'" || char === "`") quote = char;
		else if (char === "/" && line[index + 1] === "/")
			return line.slice(0, index);
	}
	return line;
}

const VITEST_CONFIGS = [
	"vitest.config.ts",
	"vitest.config.mts",
	"vitest.config.js",
	"vitest.config.mjs",
];
const CONDITIONS = ["import", "node", "default", "require"];

function withoutComments(source: string): string {
	return source
		.replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, "")
		.replace(/^[ \t]*\/\/.*$/gm, "");
}

function packageName(specifier: string): string {
	const parts = specifier.split("/");
	return specifier.startsWith("@")
		? parts.slice(0, 2).join("/")
		: (parts[0] ?? "");
}

function parseManifest(source: string | undefined): JsonObject | undefined {
	if (source === undefined) return undefined;
	try {
		const manifest: Json = JSON.parse(source);
		return isObject(manifest) ? manifest : undefined;
	} catch {
		return undefined;
	}
}

function pickTarget(value: Json | undefined): string | undefined {
	if (isString(value)) return value;
	if (isList(value)) {
		for (const entry of value) {
			const target = pickTarget(entry);
			if (target !== undefined) return target;
		}
		return undefined;
	}
	if (!isObject(value)) return undefined;
	for (const condition of CONDITIONS)
		if (condition in value) return pickTarget(value[condition]);
	return undefined;
}

export function exportTarget(
	manifest: JsonObject,
	subpath: string,
): string | undefined {
	const exports = manifest.exports;
	if (exports === undefined) {
		if (subpath !== ".") return subpath;
		const main = manifest.module ?? manifest.main;
		return isString(main) ? main : "./index.js";
	}
	if (
		!isObject(exports) ||
		!Object.keys(exports).some((key) => key.startsWith("."))
	)
		return subpath === "." ? pickTarget(exports) : undefined;
	if (subpath in exports) return pickTarget(exports[subpath]);
	for (const [pattern, value] of Object.entries(exports)) {
		const star = pattern.indexOf("*");
		if (star < 0) continue;
		const prefix = pattern.slice(0, star);
		const suffix = pattern.slice(star + 1);
		if (
			subpath.length < prefix.length + suffix.length ||
			!subpath.startsWith(prefix) ||
			!subpath.endsWith(suffix)
		)
			continue;
		const target = pickTarget(value);
		const middle = subpath.slice(prefix.length, subpath.length - suffix.length);
		return target?.replaceAll("*", middle);
	}
	return undefined;
}

type Edges = Readonly<{
	files: readonly string[];
	named?: readonly string[];
	dirs: readonly string[];
	packageDirs?: readonly string[];
	unscoped?: string | undefined;
}>;

function addsPackageExportSubpaths(
	before: JsonObject | undefined,
	after: JsonObject | undefined,
): boolean {
	if (!before || !after) return false;
	const { exports: beforeExports, ...beforeOptions } = before;
	const { exports: afterExports, ...afterOptions } = after;
	if (!isObject(beforeExports) || !isObject(afterExports)) return false;
	if (JSON.stringify(beforeOptions) !== JSON.stringify(afterOptions))
		return false;
	const previousEntries = Object.entries(beforeExports);
	const currentKeys = Object.keys(afterExports);
	return (
		currentKeys.length > previousEntries.length &&
		currentKeys.every(
			(key) => key === "." || (key.startsWith("./") && !key.includes("*")),
		) &&
		previousEntries.every(
			([key, target]) =>
				JSON.stringify(afterExports[key]) === JSON.stringify(target),
		)
	);
}

function boundaryIdentifier(
	text: string,
	match: RegExpMatchArray,
	dir: string,
): boolean {
	if (match[1] !== dir) return false;
	const start = match.index ?? 0;
	const before = text.slice(0, start);
	if (/edge\.to\s*!==\s*$/u.test(before)) return true;
	if (
		/const KNOWN_PACKAGE_PATHS = new Set\(\[\s*(?:"[a-z0-9/-]+",\s*)*$/u.test(
			before,
		)
	)
		return text.startsWith(`"${dir}",`, start);
	const edge = text.slice(
		before.lastIndexOf("{"),
		text.indexOf("}", start) + 1,
	);
	return (
		/^\{\s*from: "packages\/[a-z0-9/-]+",\s*to: "packages\/[a-z0-9/-]+",?\s*\}$/u.test(
			edge,
		) &&
		before.lastIndexOf(
			"export const canonicalWorkspaceEdges: readonly WorkspaceEdge[] = [",
		) > before.lastIndexOf("];")
	);
}

export function createWalker(repo: Repo, changes: readonly string[] = []) {
	const byName = new Map(repo.workspaces.map((ws) => [ws.name, ws]));
	const dirs = new Set<string>(["."]);
	for (const file of repo.files)
		for (let dir = posix.dirname(file); dir !== "."; dir = posix.dirname(dir))
			dirs.add(dir);
	const manifests = new Map<string, JsonObject | undefined>();
	const edgeCache = new Map<string, Edges>();

	const byDir = new Map(repo.workspaces.map((ws) => [ws.dir, ws]));
	const owners = new Map<string, Workspace | undefined>();
	const ownerOf = (path: string): Workspace | undefined => {
		if (owners.has(path)) return owners.get(path);
		let owner: Workspace | undefined;
		for (let dir = path; dir !== "." && dir !== "/"; dir = posix.dirname(dir)) {
			owner = byDir.get(dir);
			if (owner) break;
		}
		owners.set(path, owner);
		return owner;
	};
	const manifestOf = (ws: Workspace) => {
		if (!manifests.has(ws.dir))
			manifests.set(ws.dir, parseManifest(repo.read(`${ws.dir}/package.json`)));
		return manifests.get(ws.dir);
	};

	const testInputs = new Map<string, boolean>();
	function isolatedTest(path: string): boolean {
		const ws = ownerOf(path);
		if (
			!ws ||
			!path.startsWith(`${ws.dir}/test/`) ||
			(!path.endsWith(".test.ts") && !CONFORMANCE_HELPER.test(path))
		)
			return false;
		const cached = testInputs.get(path);
		if (cached !== undefined) return cached;
		const result =
			repo.files.has(path) &&
			repo.read(path) !== undefined &&
			sourceOnlyVitest(ws);
		testInputs.set(path, result);
		return result;
	}
	function sourceOnlyVitest(ws: Workspace): boolean {
		const manifest = manifestOf(ws);
		const scripts = manifest?.scripts;
		if (
			!manifest ||
			!isObject(scripts) ||
			!isString(scripts.test) ||
			!/^vitest run(?: --config (?:\.\.\/)+vitest\.config\.ts)?$/u.test(
				scripts.test,
			) ||
			scripts.posttest !== undefined
		)
			return false;
		if (
			scripts.pretest !== undefined &&
			(!isString(scripts.pretest) ||
				!/^node --experimental-strip-types (?:\.\.\/)+scripts\/dev\/ensure-built\.mts$/u.test(
					scripts.pretest,
				))
		)
			return false;
		const config = parseManifest(repo.read(`${ws.dir}/tsconfig.json`));
		if (
			!config ||
			!isObject(config.compilerOptions) ||
			config.compilerOptions.rootDir !== "src" ||
			!isList(config.include) ||
			config.include.length !== 1 ||
			config.include[0] !== "src" ||
			config.files !== undefined ||
			config.references !== undefined
		)
			return false;
		const entries = [
			manifest.exports,
			manifest.main,
			manifest.module,
			manifest.types,
			manifest.bin,
		];
		return !/\.\/test\/|"(?:test\/|\.\/\*)/u.test(JSON.stringify(entries));
	}

	const inputs = new Map<string, readonly string[]>();
	const exportAdditions = new Map<string, boolean>();
	function packageInputs(ws: Workspace): readonly string[] {
		const cached = inputs.get(ws.dir);
		if (cached) return cached;
		const scripts = manifestOf(ws)?.scripts;
		const commands = isObject(scripts)
			? Object.values(scripts).filter(isString)
			: [];
		const inside = (path: string) =>
			path.startsWith(`${ws.dir}/`) && repo.files.has(path);
		const found = new Set(
			[
				"package.json",
				"turbo.json",
				...BUNDLERS.filter((tool) =>
					commands.some((command) =>
						new RegExp(`(?:^|[\\s;&|])${tool}(?:[\\s;&|]|$)`).test(command),
					),
				).flatMap((tool) =>
					CONFIG_EXTENSIONS.map((extension) => `${tool}.config.${extension}`),
				),
			]
				.map((name) => `${ws.dir}/${name}`)
				.filter(inside),
		);
		const tsconfigs = ["tsconfig.json"]
			.concat(
				commands.flatMap((command) =>
					command
						.split(/\s*&&\s*/u)
						.filter((part) => !TYPECHECK_ONLY_CONFIG.test(part))
						.flatMap((part) => part.match(TSCONFIG) ?? []),
				),
			)
			.map((name) => posix.normalize(posix.join(ws.dir, name)));
		for (let path = tsconfigs.shift(); path; path = tsconfigs.shift()) {
			if (found.has(path) || !inside(path)) continue;
			found.add(path);
			const extended = EXTENDS.exec(repo.read(path) ?? "")?.[1] ?? "";
			for (const [, target = ""] of extended.matchAll(/"([^"]*)"/g)) {
				if (!target.startsWith(".")) continue;
				const next = posix.normalize(posix.join(posix.dirname(path), target));
				tsconfigs.push(next.endsWith(".json") ? next : `${next}.json`);
			}
		}
		const list = [...found];
		inputs.set(ws.dir, list);
		return list;
	}
	function changedInput(
		path: string,
		changed: ReadonlySet<string>,
	): string | undefined {
		const owner = ownerOf(path);
		return (
			owner &&
			packageInputs(owner).find((input) => {
				if (!changed.has(input)) return false;
				if (input !== `${owner.dir}/package.json`) return true;
				if (!exportAdditions.has(input)) {
					exportAdditions.set(
						input,
						addsPackageExportSubpaths(
							parseManifest(repo.readBase?.(input)),
							manifestOf(owner),
						),
					);
				}
				return !exportAdditions.get(input);
			})
		);
	}

	const sources = new Map<string, string | undefined>();
	function sourceFile(path: string): string | undefined {
		if (!sources.has(path)) sources.set(path, findSourceFile(path));
		return sources.get(path);
	}
	function findSourceFile(path: string): string | undefined {
		const owner = ownerOf(path);
		const bases = [path];
		if (owner && path.startsWith(`${owner.dir}/dist/`)) {
			const rest = path.slice(`${owner.dir}/dist/`.length);
			bases.push(`${owner.dir}/src/${rest}`, `${owner.dir}/${rest}`);
		}
		for (const base of bases) {
			const stem = base.replace(/\.(?:[cm]?js|jsx)$/, "");
			const candidates =
				stem !== base
					? [base, `${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.cts`]
					: [
							base,
							`${base}.ts`,
							`${base}.tsx`,
							`${base}.mts`,
							`${base}.js`,
							`${base}/index.ts`,
							`${base}/index.js`,
						];
			const found = candidates.find((candidate) => repo.files.has(candidate));
			if (found) return found;
		}
		return undefined;
	}

	const holdsPackages = (dir: string, owner: Workspace | undefined) =>
		repo.workspaces.some(
			(ws) =>
				ws.dir !== owner?.dir && (dir === "." || ws.dir.startsWith(`${dir}/`)),
		);

	const isOtherPackageRoot = (dir: string, owner: Workspace | undefined) =>
		dir !== owner?.dir && byDir.has(dir);

	function wholePackage(ws: Workspace, into: Set<string>): void {
		if (into.has(ws.dir)) return;
		into.add(ws.dir);
		for (const dependency of ws.dependencies) {
			const next = byName.get(dependency);
			if (next) wholePackage(next, into);
		}
	}

	function edges(file: string): Edges {
		const cached = edgeCache.get(file);
		if (cached) return cached;
		const result = computeEdges(file);
		edgeCache.set(file, result);
		return result;
	}

	function computeEdges(file: string): Edges {
		if (!CODE.test(file)) return { files: [], dirs: [] };
		const source = repo.read(file);
		if (source === undefined)
			return { files: [], dirs: [], unscoped: `cannot read ${file}` };
		const owner = ownerOf(file);
		const files = new Set<string>();
		const reached = new Set<string>();
		const packageDirs = new Set<string>();
		let unscoped: string | undefined;
		const specifiers: string[] = [];
		for (const match of source.matchAll(STATIC_IMPORT))
			if (match[1]) specifiers.push(match[1]);
		for (const match of source.matchAll(RESOLVE_CALL))
			if (match[1]) specifiers.push(match[1]);
		for (const match of source.matchAll(DYNAMIC_IMPORT)) {
			if (match[2]) specifiers.push(match[2]);
			else if (TEST_SIDE.test(file))
				unscoped ??= `computed import() in ${file}`;
		}
		for (const specifier of specifiers) {
			if (specifier.startsWith(".")) {
				const path = posix.normalize(
					posix.join(posix.dirname(file), specifier),
				);
				if (path.startsWith("../")) {
					unscoped ??= `${file} imports outside the repository`;
					continue;
				}
				const target = sourceFile(path);
				if (target) files.add(target);
				else if (dirs.has(path)) reached.add(path);
				else if (!owner || !path.startsWith(`${owner.dir}/`))
					unscoped ??= `cannot resolve ${specifier} from ${file}`;
				continue;
			}
			const name = packageName(specifier);
			const ws = byName.get(name);
			if (!ws) continue;
			const manifest = manifestOf(ws);
			const subpath = `.${specifier.slice(name.length)}`;
			const entry = manifest ? exportTarget(manifest, subpath) : undefined;
			const target =
				entry === undefined
					? undefined
					: sourceFile(posix.normalize(posix.join(ws.dir, entry)));
			if (target) files.add(target);
			else wholePackage(ws, packageDirs);
		}
		const loadsWhatItNames = VITEST_CONFIGS.includes(posix.basename(file));
		const named = new Set<string>();
		const text = withoutComments(source);
		const helperMetadata =
			owner &&
			file === `${owner.dir}/src/boundaries.ts` &&
			changes.length > 0 &&
			changes.every(
				(path) =>
					ownerOf(path) === owner &&
					CONFORMANCE_HELPER.test(path) &&
					isolatedTest(path),
			);
		if (text.includes("publish-deps.sh")) named.add(PUBLISHER);
		for (const match of text.matchAll(PATH_LITERAL)) {
			if (helperMetadata && boundaryIdentifier(text, match, owner.dir))
				continue;
			const literal = match[1] ?? "";
			const bare = BARE_DIR.test(literal);
			if (bare && isStringTest(text, match)) continue;
			const prefix = literal.endsWith("/");
			const bases = /^(?:apps|packages|examples|tools)\//.test(literal)
				? ["."]
				: [posix.dirname(file), ...(owner ? [owner.dir] : [])];
			for (const base of bases) {
				const path = posix
					.normalize(posix.join(base, literal))
					.replace(/\/$/, "");
				if (path === ".." || path.startsWith("../")) continue;
				const target = bare ? undefined : sourceFile(path);
				if (target && (loadsWhatItNames || ownerOf(target) === owner))
					files.add(target);
				else if (target) named.add(target);
				else if (!dirs.has(path)) continue;
				else if (holdsPackages(path, owner) && prefix) continue;
				else if (isOtherPackageRoot(path, owner) && !TEST_SIDE.test(file))
					continue;
				else if (holdsPackages(path, owner))
					unscoped ??= `${file} names ${path}/, which holds other packages`;
				else reached.add(path);
			}
		}
		return {
			files: [...files],
			named: [...named],
			dirs: [...reached],
			packageDirs: [...packageDirs],
			unscoped,
		};
	}

	function reaches(
		entry: string,
		changed: ReadonlySet<string>,
		lenient = false,
		unaffected?: Set<string>,
	): string | undefined {
		const queue = [entry];
		const seen = new Set<string>();
		for (const file of queue) {
			if (seen.has(file) || unaffected?.has(file)) continue;
			seen.add(file);
			if (changed.has(file)) return file;
			const input = changedInput(file, changed);
			if (input) return input;
			const next = edges(file);
			if (next.unscoped && !lenient) return next.unscoped;
			for (const path of next.named ?? []) {
				if (changed.has(path)) return path;
				const namedInput = changedInput(path, changed);
				if (namedInput) return namedInput;
			}
			for (const dir of [...next.dirs, ...(next.packageDirs ?? [])]) {
				const prefix = dir === "." ? "" : `${dir}/`;
				for (const path of changed) {
					if (!path.startsWith(prefix)) continue;
					if (!next.dirs.includes(dir) && isolatedTest(path)) continue;
					if (
						privatePackageInput(path) &&
						repo.files.has(path) &&
						repo.read(path) !== undefined &&
						(!next.dirs.includes(dir) ||
							CLI_PACKAGES.has(dir) ||
							((path === PUBLISHER || path === RUNNER_README) &&
								dir === PROVIDER))
					)
						continue;
					const owner = ownerOf(path);
					if (
						!owner ||
						!isWorkspaceModelInput(path, owner.dir) ||
						dir === `${owner.dir}/model`
					)
						return path;
				}
			}
			queue.push(...next.files);
		}
		if (unaffected) for (const file of seen) unaffected.add(file);
		return undefined;
	}

	return { reaches, edges, ownerOf, manifestOf, isolatedTest };
}

function commandRuntimeTests(
	dir: string,
	repo: Repo,
	changed: ReadonlySet<string>,
): Set<string> | undefined {
	const registry = "scripts/checks/test-deps-runtime-reaches.json";
	const versions = [repo.read(registry)];
	if (changed.has(registry)) versions.push(repo.readBase?.(registry));
	const tests = new Set<string>();
	for (const version of versions) {
		const entries = parseManifest(version)?.reaches;
		if (!isList(entries)) return undefined;
		let registered = false;
		for (const entry of entries) {
			if (!isObject(entry) || !isString(entry.from)) return undefined;
			if (
				!entry.from.startsWith(`${COMMANDS}/`) &&
				!entry.from.startsWith(`${CODEGEN}/`)
			)
				continue;
			if (!TEST_FILE.test(entry.from) || !repo.files.has(entry.from))
				return undefined;
			registered = true;
			if (entry.from.startsWith(`${dir}/`)) tests.add(entry.from);
		}
		if (!registered) return undefined;
	}
	return tests;
}

export function planDependentTests(
	changedPaths: readonly string[],
	repo: Repo,
	readRootFile?: ReadRootFile,
): TestPlan {
	const changed = changedPaths
		.map((path) => path.trim())
		.filter((path) => path !== "");
	const outside = changed.filter(
		(path) => !repo.workspaces.some((ws) => path.startsWith(`${ws.dir}/`)),
	);
	const lanes = affectedLanes(
		changed,
		(path) => repo.files.has(path),
		repo.laneGlobs,
		readRootFile,
	);
	if (lanes.mode === "all" && (outside.length > 0 || changed.length === 0))
		return { mode: "all", reason: lanes.reason };
	const walker = createWalker(repo, changed);
	const changedSet = new Set(changed);
	const changedPackages = new Set<string>();
	const supportOwners = new Set<string>();
	const isolatedOwners = new Set<string>();
	for (const path of changed) {
		const owner = walker.ownerOf(path);
		if (owner && !privatePackageInput(path) && walker.isolatedTest(path)) {
			if (CONFORMANCE_HELPER.test(path)) supportOwners.add(owner.dir);
			else isolatedOwners.add(owner.dir);
			continue;
		}
		if (
			owner &&
			!isWorkspaceModelInput(path, owner.dir) &&
			!(
				(path === "packages/internal/economics/pricing/README.md" ||
					privatePackageInput(path)) &&
				repo.files.has(path) &&
				repo.read(path) !== undefined
			)
		)
			changedPackages.add(owner.dir);
	}
	const byName = new Map(repo.workspaces.map((ws) => [ws.name, ws]));
	const dependents = new Set<string>(
		[...supportOwners].filter((dir) => !changedPackages.has(dir)),
	);
	let grew = true;
	while (grew) {
		grew = false;
		for (const ws of repo.workspaces) {
			if (changedPackages.has(ws.dir) || dependents.has(ws.dir)) continue;
			const depends = ws.dependencies.some((name) => {
				const dependency = byName.get(name);
				return (
					dependency !== undefined &&
					(changedPackages.has(dependency.dir) ||
						dependents.has(dependency.dir))
				);
			});
			if (depends) {
				dependents.add(ws.dir);
				grew = true;
			}
		}
	}
	function hasProductionImpact(root: Workspace): boolean {
		const pending = new Set([root]);
		for (const current of pending) {
			const manifest = walker.manifestOf(current);
			if (!manifest) return true;
			for (const name of current.dependencies) {
				const next = byName.get(name);
				if (
					!next ||
					!(changedPackages.has(next.dir) || dependents.has(next.dir))
				)
					continue;
				if (
					isObject(manifest.devDependencies) &&
					Object.hasOwn(manifest.devDependencies, name) &&
					[
						manifest.dependencies,
						manifest.peerDependencies,
						manifest.optionalDependencies,
					].every(
						(section) =>
							section === undefined ||
							(isObject(section) && !Object.hasOwn(section, name)),
					)
				)
					continue;
				if (changedPackages.has(next.dir)) return true;
				pending.add(next);
			}
		}
		return false;
	}
	const bystanders = repo.workspaces
		.map((ws) => ws.dir)
		.filter((dir) => !changedPackages.has(dir) && !dependents.has(dir));
	const testsOf = new Map<string, string[]>();
	for (const path of repo.files) {
		if (
			!TEST_FILE.test(path) ||
			/(?:^|\/)(?:node_modules|dist)\//.test(path) ||
			isManualVerificationTest(path)
		)
			continue;
		const owner = walker.ownerOf(path);
		if (owner)
			testsOf.set(owner.dir, [...(testsOf.get(owner.dir) ?? []), path]);
	}
	const full = [...changedPackages].filter(
		(dir) => !isManualVerificationWorkspace(dir),
	);
	const subsets = new Map<string, readonly string[]>();
	const skipped: string[] = [];
	const candidates = [
		...[...dependents].map((dir) => ({ dir, lenient: false })),
		...bystanders.map((dir) => ({ dir, lenient: !isolatedOwners.has(dir) })),
	].sort((a, b) => a.dir.localeCompare(b.dir));
	const strictMisses = new Set<string>();
	const lenientMisses = new Set<string>();
	for (const { dir, lenient } of candidates) {
		const misses = lenient ? lenientMisses : strictMisses;
		if (isManualVerificationWorkspace(dir)) continue;
		const ws = repo.workspaces.find((entry) => entry.dir === dir);
		const scripts = ws ? walker.manifestOf(ws)?.scripts : undefined;
		const test = isObject(scripts) ? scripts.test : undefined;
		if (!isString(test)) continue;
		const canSelectFiles = PLAIN_VITEST.test(test.trim());
		let runtimeTests: ReadonlySet<string> | undefined;
		const hasRuntimeFixtures = dir === COMMANDS || dir === CODEGEN;
		if (hasRuntimeFixtures && !lenient && ws && !hasProductionImpact(ws))
			runtimeTests = commandRuntimeTests(dir, repo, changedSet);
		if (
			(!canSelectFiles || (hasRuntimeFixtures && !runtimeTests)) &&
			!lenient
		) {
			full.push(dir);
			continue;
		}
		const config = VITEST_CONFIGS.map((name) => `${dir}/${name}`).find((path) =>
			repo.files.has(path),
		);
		if (
			config &&
			walker.reaches(config, changedSet, lenient, misses) !== undefined
		) {
			full.push(dir);
			continue;
		}
		const tests = testsOf.get(dir) ?? [];
		const selected = tests.filter(
			(path) =>
				runtimeTests?.has(path) ||
				walker.reaches(path, changedSet, lenient, misses) !== undefined,
		);
		if (selected.length === 0) {
			if (!lenient) skipped.push(dir);
		} else if (!canSelectFiles || selected.length === tests.length)
			full.push(dir);
		else
			subsets.set(
				dir,
				selected.map((path) => path.slice(dir.length + 1)).sort(),
			);
	}
	return { mode: "scoped", full: full.sort(), subsets, skipped };
}

export type GraphTask = Readonly<{
	cacheMiss?: boolean;
	taskId: string;
	task: string;
	directory: string;
	command?: string | undefined;
	dependencies?: readonly string[] | undefined;
}>;

export type TestGraph = (dirs: readonly string[]) => readonly GraphTask[];

function packageTestScript(dir: string): string | undefined {
	try {
		const manifest = parseManifest(readFileSync(`${dir}/package.json`, "utf8"));
		const scripts = manifest?.scripts;
		if (!isObject(scripts)) return undefined;
		return isString(scripts.test) ? scripts.test : undefined;
	} catch {
		return undefined;
	}
}

function turboAffectedArgs(): readonly string[] {
	return process.env.HOBO_TURBO_USE_AFFECTED === "1" ? ["--affected"] : [];
}

export const BUILD_TASK_MB = 1024;
export const BUILD_RESERVE_MB = 768;
const NO_TEST_TASK_CACHE = "--cache=local:,remote:";

export function buildTaskConcurrency(
	input: Readonly<{ cpuCount: number; limitMb: number }>,
): number {
	const byMemory = Math.floor(
		(input.limitMb - BUILD_RESERVE_MB) / BUILD_TASK_MB,
	);
	return Math.max(1, Math.min(Math.floor(input.cpuCount), byMemory));
}

const MIB = 1024 * 1024;

function cgroupMemoryMaxMb(): number | undefined {
	try {
		const max = readFileSync("/sys/fs/cgroup/memory.max", "utf8").trim();
		return /^\d+$/u.test(max) ? Math.floor(Number(max) / MIB) : undefined;
	} catch {
		return undefined;
	}
}

function jobMemoryLimitMb(): number {
	const cgroup = cgroupMemoryMaxMb();
	if (cgroup !== undefined) return cgroup;
	const configured = Number(process.env.HOBO_CI_JOB_MEMORY_MB);
	return Number.isFinite(configured) && configured >= 1
		? Math.floor(configured)
		: Math.floor(totalmem() / MIB);
}

export function buildConcurrencyFromEnv(): string {
	const configured = process.env.HOBO_TURBO_BUILD_CONCURRENCY?.trim();
	if (configured) return configured;
	return String(
		buildTaskConcurrency({
			cpuCount: availableParallelism(),
			limitMb: jobMemoryLimitMb(),
		}),
	);
}

export function planCommands(
	plan: TestPlan,
	turboArgs: readonly string[],
	concurrency: string,
	graph: TestGraph,
	buildConcurrency?: string,
	readTestScript: (dir: string) => string | undefined = packageTestScript,
): readonly (readonly string[])[] {
	const test = ["exec", "turbo", "run", "test"];
	const parallel = `--concurrency=${concurrency}`;
	const affected = turboAffectedArgs();
	if (plan.mode === "all")
		return [
			[
				...test,
				...affected,
				...manualVerificationWorkspaces.map((dir) => `--filter=!./${dir}`),
				parallel,
				...turboArgs,
			],
		];
	const slices = plan.vitestShards ?? new Map<string, VitestShardSlices>();
	const commands: string[][] = [];
	const passWithNoTests = (dir: string): readonly string[] =>
		/(?:^|\s)--passWithNoTests(?:\s|=|$)/u.test(readTestScript(dir) ?? "")
			? []
			: ["--passWithNoTests"];
	const buildFirst = buildConcurrency !== undefined && affected.length === 0;
	const buildPass = (tasks: readonly GraphTask[]) => {
		const builds = tasks
			.filter((task) => task.task === "build")
			.map((task) => task.taskId);
		if (buildFirst && builds.length > 0)
			commands.push([
				"exec",
				"turbo",
				"run",
				...builds,
				"--continue",
				`--concurrency=${buildConcurrency}`,
				...turboArgs,
			]);
	};
	if (plan.subsets.size === 0 && slices.size === 0) {
		if (plan.full.length > 0 && buildFirst) buildPass(graph(plan.full));
		if (plan.full.length > 0)
			commands.push([
				...test,
				...affected,
				...plan.full.map((dir) => `--filter=./${dir}`),
				"--continue",
				parallel,
				...turboArgs,
			]);
		return commands;
	}
	const separateTests = new Set(
		[...plan.subsets.keys(), ...slices.keys()].map((dir) => `${dir}\0test`),
	);
	const planned = graph([
		...new Set([...plan.full, ...plan.subsets.keys(), ...slices.keys()]),
	]);
	buildPass(planned);
	const onlyPrerequisitesRemain =
		buildFirst &&
		plan.full.length === 0 &&
		planned.every(
			(task) =>
				task.task === "build" ||
				separateTests.has(`${task.directory}\0${task.task}`),
		);
	const tasks = planned
		.filter(
			(task) =>
				!(onlyPrerequisitesRemain && task.task === "build") &&
				!separateTests.has(`${task.directory}\0${task.task}`),
		)
		.map((task) => task.taskId);
	if (tasks.length > 0)
		commands.push([
			"exec",
			"turbo",
			"run",
			...tasks,
			"--continue",
			parallel,
			...turboArgs,
		]);
	for (const [dir, files] of plan.subsets)
		if (!slices.has(dir))
			commands.push([
				...test,
				`--filter=./${dir}`,
				"--only",
				NO_TEST_TASK_CACHE,
				parallel,
				"--",
				...passWithNoTests(dir),
				...files,
			]);
	for (const [dir, spec] of [...slices].sort(([a], [b]) => a.localeCompare(b)))
		for (const index of [...spec.indexes].sort((a, b) => a - b))
			commands.push([
				...test,
				`--filter=./${dir}`,
				"--only",
				NO_TEST_TASK_CACHE,
				parallel,
				"--",
				...passWithNoTests(dir),
				...(shardConfigs.has(dir) ? [`--config=${shardConfigs.get(dir)}`] : []),
				`--shard=${index + 1}/${spec.count}`,
				...(plan.subsets.get(dir) ?? []),
			]);
	return commands;
}

export type TurboGraphOptions = Readonly<{
	affected?: boolean;
	scmBase?: string;
}>;

export function turboTestGraph(
	dirs: readonly string[],
	options?: TurboGraphOptions,
): readonly GraphTask[] {
	const turboArgs = [
		"run",
		"test",
		...(options?.affected
			? ["--affected"]
			: dirs.map((dir) => `--filter=./${dir}`)),
		"--dry=json",
	];
	const env = { ...process.env };
	if (options?.scmBase) env.TURBO_SCM_BASE = options.scmBase;
	const dry = spawnTurbo(turboArgs, env);
	if (dry.status !== 0)
		throw new Error(
			`turbo --dry=json failed: ${dry.error?.message ?? dry.stderr}`,
		);
	const parsed: Json = JSON.parse(dry.stdout);
	if (!isObject(parsed) || !isList(parsed.tasks))
		throw new Error("turbo --dry=json printed no task list");
	const tasks: GraphTask[] = [];
	for (const task of parsed.tasks) {
		if (
			!isObject(task) ||
			!isString(task.taskId) ||
			!isString(task.task) ||
			!isString(task.directory)
		)
			throw new Error(`turbo --dry=json task without an id: ${tag(task)}`);
		tasks.push({
			taskId: task.taskId,
			task: task.task,
			cacheMiss: isObject(task.cache) && task.cache.status === "MISS",
			directory: task.directory,
			command: isString(task.command) ? task.command : undefined,
			dependencies:
				isList(task.dependencies) && task.dependencies.every(isString)
					? task.dependencies
					: undefined,
		});
	}
	return tasks;
}

export function turboAffectedTestDirectories(
	scmBase: string,
): ReadonlySet<string> {
	const tasks = turboTestGraph([], { affected: true, scmBase });
	return new Set(
		tasks.filter((task) => task.task === "test").map((task) => task.directory),
	);
}

export function intersectScopedPlanWithTurboAffected(
	plan: TestPlan,
	affected: ReadonlySet<string>,
	workspaces: readonly Workspace[],
): TestPlan {
	if (plan.mode === "all") return plan;
	const workspaceDirs = new Set(workspaces.map((ws) => ws.dir));
	const keep = (dir: string) => affected.has(dir) && workspaceDirs.has(dir);
	const full = plan.full.filter(keep);
	const subsets = new Map([...plan.subsets].filter(([dir]) => keep(dir)));
	const vitestShards =
		plan.vitestShards === undefined
			? undefined
			: new Map([...plan.vitestShards].filter(([dir]) => keep(dir)));
	for (const dir of affected) {
		if (!workspaceDirs.has(dir) || full.includes(dir) || subsets.has(dir))
			continue;
		full.push(dir);
	}
	full.sort();
	return {
		mode: "scoped",
		full,
		subsets,
		vitestShards,
		skipped: plan.skipped.filter((dir) => !keep(dir)),
	};
}

export function planDependentTestsForTurboAffected(
	changedPaths: readonly string[],
	repo: Repo,
	scmBase: string,
	readRootFile?: ReadRootFile,
): TestPlan {
	const plan = planDependentTests(changedPaths, repo, readRootFile);
	if (plan.mode === "all") return plan;
	const affected = turboAffectedTestDirectories(scmBase);
	if (affected.size === 0)
		return { mode: "scoped", full: [], subsets: new Map(), skipped: [] };
	return intersectScopedPlanWithTurboAffected(plan, affected, repo.workspaces);
}

function alignPlanWithTurboAffectedFromEnv(
	plan: TestPlan,
	workspaces: readonly Workspace[],
): TestPlan {
	if (plan.mode === "all" || process.env.HOBO_TURBO_USE_AFFECTED !== "1")
		return plan;
	const scmBase = process.env.TURBO_SCM_BASE?.trim();
	if (!scmBase) return plan;
	return intersectScopedPlanWithTurboAffected(
		plan,
		turboAffectedTestDirectories(scmBase),
		workspaces,
	);
}

export function planHasWorkspaceWork(plan: TestPlan): boolean {
	if (plan.mode === "all") return true;
	return (
		plan.full.length > 0 ||
		plan.subsets.size > 0 ||
		(plan.vitestShards?.size ?? 0) > 0
	);
}

const CHROMIUM_TEST_FILES = new Map([
	[
		"apps/cli",
		[
			"test/evals/browser-pages.bombadil.eval.test.ts",
			"test/mcp-store-choice-visual.test.ts",
		],
	],
	[
		"packages/internal/providers/data/wasm-sqlite",
		["test/opfs.browser.test.ts"],
	],
]);

export function workspaceTestsNeedChromium(plan: TestPlan): boolean {
	if (plan.mode === "all") return true;
	for (const [dir, files] of CHROMIUM_TEST_FILES) {
		if (plan.full.includes(dir)) return true;
		const selected = plan.subsets.get(dir);
		if (selected?.some((filter) => files.some((file) => file.includes(filter))))
			return true;
		if (selected === undefined && plan.vitestShards?.has(dir)) return true;
	}
	return false;
}

function installChromiumForWorkspaceTests(plans: readonly TestPlan[]): number {
	if (process.env.CI !== "true" && process.env.GITHUB_ACTIONS !== "true")
		return 0;
	if (!plans.some((plan) => workspaceTestsNeedChromium(plan))) return 0;
	const result = spawnSync("bash", ["scripts/ci/chromium.sh"], {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "inherit"],
	});
	if (result.status === 0)
		process.env.PLAYWRIGHT_CHROMIUM_PATH = result.stdout.trim();
	return result.status ?? 1;
}

function runPlan(
	plan: TestPlan,
	turboArgs: readonly string[],
	chromiumReady = false,
): number {
	if (!planHasWorkspaceWork(plan)) {
		console.error("dependent-tests: no workspace tests selected");
		return 0;
	}
	if (!chromiumReady) {
		const exit = installChromiumForWorkspaceTests([plan]);
		if (exit !== 0) return exit;
	}
	let status = 0;
	for (const args of planCommands(
		plan,
		turboArgs,
		process.env.HOBO_TURBO_CONCURRENCY ?? "100%",
		turboTestGraph,
		buildConcurrencyFromEnv(),
	)) {
		const { command, prefix } = workspaceTurbo(args);
		console.log(`$ ${command} ${prefix.join(" ")}`);
		const exit = spawnSync(command, prefix, { stdio: "inherit" }).status ?? 1;
		if (exit !== 0) status = exit;
	}
	return status;
}

function wasmtimeTasks(tasks: readonly GraphTask[]): Set<string> {
	const consumers = new Map<string, string[]>();
	const required = new Set<string>();
	for (const task of tasks) {
		if (
			task.directory === "packages/internal/runtime/wasm" ||
			task.directory === "packages/internal/runtime/local" ||
			task.directory === "apps/cli" ||
			(task.task === "test" && !task.dependencies?.length)
		)
			required.add(task.taskId);
		for (const dep of task.dependencies ?? []) {
			const next = consumers.get(dep) ?? [];
			next.push(task.taskId);
			consumers.set(dep, next);
		}
	}
	for (const id of required)
		for (const consumer of consumers.get(id) ?? []) required.add(consumer);
	return required;
}

export function sharedWorkspaceCommands(
	plans: readonly TestPlan[],
	graph: TestGraph,
	buildConcurrency: string,
	durations: WorkspaceDurationTable = loadWorkspaceDurations(),
	repo?: Repo,
	pricingRivetPassed = false,
):
	| Readonly<{
			build: readonly string[];
			buildMisses: number;
			tests: readonly (readonly WorkspaceTestCommand[])[];
	  }>
	| undefined {
	if (turboAffectedArgs().length > 0) return undefined;
	if (!plans.every((plan) => plan.mode === "scoped")) return undefined;
	const units = plans.map(
		(plan) =>
			new Set([
				...plan.full,
				...plan.subsets.keys(),
				...(plan.vitestShards?.keys() ?? []),
			]),
	);
	const dirs = new Set(units.flatMap((selected) => [...selected]));
	if (pricingRivetPassed) dirs.delete(RIVET_IAC);
	const tasks = dirs.size > 0 ? graph([...dirs]) : [];
	const builds = new Set(
		tasks.filter((task) => task.task === "build").map((task) => task.taskId),
	);
	const testTasks = tasks.filter((task) => task.task === "test");
	const executable = testTasks.filter(
		(task) => task.command !== "<NONEXISTENT>",
	);
	if (
		new Set(testTasks.map((task) => task.directory)).size !==
			testTasks.length ||
		testTasks.length !== dirs.size ||
		testTasks.some((task) => !dirs.has(task.directory)) ||
		tasks.some(
			(task) =>
				(task.task !== "build" && task.task !== "test") ||
				task.dependencies === undefined ||
				task.dependencies.some((dependency) => !builds.has(dependency)),
		)
	)
		return undefined;
	const warmup = wasmtimeTasks(tasks);
	const tests = plans.map((plan, index) => {
		const selected = units[index];
		return executable
			.filter((task) => selected?.has(task.directory))
			.flatMap((task) => {
				const dir = task.directory;
				const files = plan.subsets.get(dir);
				const slices = plan.vitestShards?.get(dir);
				const single: TestPlan = {
					mode: "scoped",
					full: plan.full.includes(dir) ? [dir] : [],
					subsets: new Map(files === undefined ? [] : [[dir, files]]),
					vitestShards:
						slices === undefined ? undefined : new Map([[dir, slices]]),
					skipped: [],
				};
				const estimated =
					planUnitLoadSeconds(plan, dir, repo, durations) /
					(slices?.count ?? 1);
				const seconds = Math.max(
					estimated,
					durations.queueMinimums?.get(dir) ?? 0,
					...(files ?? []).map(
						(file) => durations.queueMinimums?.get(`${dir}/${file}`) ?? 0,
					),
				);
				return planCommands(single, [], "1", () => [task]).map((command) => {
					const exclusive = exclusiveWorkspaceAccess(
						dir,
						files,
						command.find((arg) => arg.startsWith("--shard=")),
					);
					const args = command.includes("--only")
						? command
						: [...command, "--only", NO_TEST_TASK_CACHE];
					return {
						wholeSuite:
							single.full.length &&
							!files &&
							!slices &&
							task.command &&
							task.taskId.endsWith("#test")
								? task.taskId.slice(0, -"#test".length)
								: undefined,
						warmWasmtime: warmup.has(task.taskId),
						exclusive,
						args: exclusive
							? [
									...args,
									...(args.includes("--") ? [] : ["--"]),
									"--no-file-parallelism",
								]
							: args,
						seconds,
					};
				});
			});
	});
	return {
		buildMisses: tasks.filter((task) => task.task === "build" && task.cacheMiss)
			.length,
		build: builds.size
			? ["exec", "turbo", "run", ...builds, `--concurrency=${buildConcurrency}`]
			: [],
		tests,
	};
}

type WorkspaceTestCommand = Readonly<{
	exclusive?: boolean;
	wholeSuite?: string | undefined;
	warmWasmtime?: boolean;
	args: readonly string[];
	seconds: number;
}>;

type WorkspaceTiming = {
	phase: string;
	commands?: ReturnType<typeof queueWorkspaceTests>;
	argv?: readonly string[];
	engine?: string;
	code?: number;
	shard?: number | undefined;
	command?: number;
};

export function queueWorkspaceTests(
	tests: readonly (readonly WorkspaceTestCommand[])[],
	shards: readonly number[],
) {
	return tests
		.flatMap((commands, index) =>
			commands.map((command, position) => ({
				...command,
				shard: shards[index],
				position,
			})),
		)
		.sort((a, b) => b.seconds - a.seconds);
}

function exclusiveWorkspaceAccess(
	dir: string,
	files: readonly string[] | undefined,
	shard: string | undefined,
) {
	return (
		dir === "tools/rivet-composition" ||
		(dir === "apps/cli" &&
			(!files || files.some(buildsCliWorkspace)) &&
			(!shard || shard.startsWith("--shard=1/")))
	);
}

export async function runWorkspaceQueue<T extends { exclusive?: boolean }>(
	work: readonly T[],
	concurrency: number,
	run: (item: T) => Promise<number>,
): Promise<number> {
	const readers = work.filter((item) => !item.exclusive);
	let failed = false;
	await Promise.all(
		Array.from({ length: Math.min(concurrency, readers.length) }, async () => {
			for (let item = readers.shift(); item; item = readers.shift()) {
				if ((await run(item)) !== 0) failed = true;
			}
		}),
	);
	for (const item of work) {
		if (item.exclusive && (await run(item)) !== 0) failed = true;
	}
	return failed ? 1 : 0;
}

function hasGitAncestor(dir: string): boolean {
	for (let current = dir; ; current = dirname(current)) {
		try {
			lstatSync(join(current, ".git"));
			return true;
		} catch (error) {
			if (
				!(error instanceof Error && "code" in error && error.code === "ENOENT")
			)
				throw error;
		}
		if (current === dirname(current)) return false;
	}
}

const MAX_SHARD_SCRATCH_PATH_BYTES = 37;
const SHARD_SCRATCH_PREFIX = "hs-";

function workspaceScratchParent(preferred: string): string {
	for (const dir of new Set([tmpdir(), "/tmp", preferred, "/dev/shm"])) {
		if (!isAbsolute(dir)) continue;
		try {
			const canonical = realpathSync(dir);
			if (
				Buffer.byteLength(join(canonical, `${SHARD_SCRATCH_PREFIX}XXXXXX`)) >
				MAX_SHARD_SCRATCH_PATH_BYTES
			)
				continue;
			accessSync(canonical, constants.W_OK | constants.X_OK);
			const git = spawnSync(
				"git",
				["-C", canonical, "rev-parse", "--git-dir"],
				{
					encoding: "utf8",
					env: { ...process.env, LC_ALL: "C" },
				},
			);
			if (
				git.status === 128 &&
				/not a git repository/u.test(git.stderr) &&
				!hasGitAncestor(canonical)
			)
				return canonical;
		} catch (error) {
			if (
				!(
					error instanceof Error &&
					"code" in error &&
					["ENOENT", "EACCES", "EROFS"].includes(String(error.code))
				)
			)
				throw error;
		}
	}
	throw new Error(
		"cannot find workspace test scratch space outside a Git checkout",
	);
}

export function batchWorkspaceBuild(
	buildCount: number,
	misses: number,
	env: NodeJS.ProcessEnv,
): boolean {
	return (
		buildCount > 0 &&
		misses === buildCount &&
		!env.TURBO_CACHE?.includes("remote:") &&
		(env.HOBO_CI_BATCH_BUILD === "1" || Boolean(env.HOBO_CI_PART))
	);
}

async function runWorkspaceShards(
	plans: readonly TestPlan[],
	shards: readonly number[],
	count: number,
	durations: WorkspaceDurationTable,
	repo: Repo,
): Promise<number> {
	const root = process.env.LANE_TMP;
	if (!root) throw new Error("a workspace shard batch requires LANE_TMP");
	const chromium = installChromiumForWorkspaceTests(plans);
	if (chromium !== 0) return chromium;
	const workers = Math.min(
		availableParallelism(),
		Number(process.env.HOBO_TEST_MAX_WORKERS) || availableParallelism(),
	);
	const shared = sharedWorkspaceCommands(
		plans,
		turboTestGraph,
		buildConcurrencyFromEnv(),
		durations,
		repo,
		process.env.EVENT_NAME === "pull_request" &&
			(process.env.HOBO_PRICING_RIVET_PASSED === "1" ||
				process.env.HOBO_PRICING_RIVET_ASSIGNED === "1"),
	);
	if (!shared) {
		console.log("Workspace shards will use the serial planner on this runner");
		return (
			plans.map((plan) => runPlan(plan, [], true)).find((code) => code !== 0) ??
			0
		);
	}
	const work = queueWorkspaceTests(shared.tests, shards);
	const timingPath = join(root, "workspace-timings.jsonl");
	const timing = (record: WorkspaceTiming) =>
		appendFileSync(
			timingPath,
			`${JSON.stringify({ at: Date.now(), ...record })}\n`,
		);
	timing({ phase: "plan", commands: work });
	const concurrency = Math.max(1, Math.min(work.length, Math.floor(workers)));
	const scratchParent = workspaceScratchParent(root);
	if (shared.build.length > 0) {
		const started = performance.now();
		const packages = shared.build
			.slice(3, -1)
			.map((id) => id.slice(0, -"#build".length));
		const batch =
			batchWorkspaceBuild(packages.length, shared.buildMisses, process.env) &&
			packages.every((name) =>
				repo.workspaces.some((pkg) => pkg.name === name),
			);
		console.log(
			`Workspace prerequisites: ${shared.buildMisses}/${packages.length} build misses, engine=${batch ? "tsrs" : "turbo"}`,
		);
		timing({ phase: "build-start", engine: batch ? "tsrs" : "turbo" });
		let status: number;
		if (batch) {
			try {
				await buildWorkspace({
					packages,
					builders: workers,
					verifyGenerated: true,
				});
				status = 0;
			} catch (error) {
				console.error(String(error));
				status = 1;
			}
		} else {
			const { command, prefix } = workspaceTurbo(shared.build);
			status = spawnSync(command, prefix, { stdio: "inherit" }).status ?? 1;
		}
		timing({ phase: "build-finish", code: status });
		console.log(
			`Workspace shared build: ${Math.round((performance.now() - started) / 1000)}s`,
		);
		if (status !== 0) return status;
	}
	console.log(
		`Running ${work.length} commands from ${shards.length} workspace shards with ${concurrency} concurrent workers`,
	);
	const status = await runWorkspaceQueue(work, concurrency, async (item) => {
		const dir = join(root, `workspace-shard-${item.shard}`);
		mkdirSync(dir, { recursive: true });
		const log = join(dir, `command-${item.position}.log`);
		const scratch = mkdtempSync(join(scratchParent, SHARD_SCRATCH_PREFIX));
		const state = join(scratch, "state");
		const config = join(scratch, "config");
		mkdirSync(state, { mode: 0o700 });
		mkdirSync(config, { mode: 0o700 });
		const fd = openSync(log, "w");
		const began = performance.now();
		const command = { shard: item.shard, command: item.position };
		const launch = workspaceTurbo(item.args);
		timing({
			phase: "test-start",
			...command,
			argv: [launch.command, ...launch.prefix],
		});
		let code: number;
		try {
			code = await new Promise<number>((resolve) => {
				const child = spawn(launch.command, launch.prefix, {
					stdio: ["ignore", fd, fd],
					env: {
						...process.env,
						TMPDIR: scratch,
						TMP: scratch,
						TEMP: scratch,
						XDG_STATE_HOME: state,
						XDG_CONFIG_HOME: config,
						HOBO_TEST_WASMTIME_WARMUP: item.warmWasmtime === false ? "0" : "1",
						HOBO_TEST_MAX_WORKERS: String(
							Math.max(1, Math.floor(workers / concurrency)),
						),
					},
				});
				child.once("error", () => resolve(1));
				child.once("close", (exit) => resolve(exit ?? 1));
			});
		} finally {
			closeSync(fd);
			rmSync(scratch, { recursive: true, force: true });
		}
		const elapsed = Math.round((performance.now() - began) / 1000);
		timing({ phase: "test-finish", ...command, code });
		process.stdout.write(
			`Workspace shard ${item.shard}/${count} command ${item.position + 1}: ${elapsed}s (${code === 0 ? "passed" : "failed"})\n${readFileSync(log, "utf8")}\n`,
		);
		return code;
	});
	if (status !== 0) return status;
	if (process.env.HOBO_REPORT_WORKSPACE_SUITES === "1") {
		const suites = shared.tests
			.flat()
			.flatMap(({ wholeSuite }) => (wholeSuite ? [wholeSuite] : []));
		writeSync(3, `${suites.join("\n")}\n`);
	}
	return 0;
}

function describePlan(plan: TestPlan): string {
	if (plan.mode === "all")
		return `dependent-tests: whole workspace (${plan.reason})`;
	const lines = [
		`dependent-tests: ${plan.full.length} whole suite(s), ${plan.subsets.size} subset(s), ${plan.vitestShards?.size ?? 0} vitest-sharded suite(s), ${plan.skipped.length} dependent(s) skipped`,
		...plan.full.map((dir) => `  whole  ${dir}`),
		...[...plan.subsets].map(
			([dir, files]) => `  subset ${dir}: ${files.join(" ")}`,
		),
		...[...(plan.vitestShards ?? new Map<string, VitestShardSlices>())].map(
			([dir, spec]) =>
				`  sliced ${dir}: vitest ${spec.indexes.map((index) => `${index + 1}/${spec.count}`).join(" ")}`,
		),
		...(plan.skipped.length > 20
			? []
			: plan.skipped.map((dir) => `  skip   ${dir}`)),
	];
	return lines.join("\n");
}

export function readRepo(base?: string): Repo {
	const listed = spawnSync("git", ["ls-files", "-z"], {
		encoding: "utf8",
		maxBuffer: 256 * 1024 * 1024,
	});
	if (listed.status !== 0)
		throw new Error("dependent-tests: git ls-files failed");
	const reads = new Map<string, string | undefined>();
	const baseReads = new Map<string, string | undefined>();
	return {
		files: new Set(listed.stdout.split("\0").filter((path) => path !== "")),
		read: (path) => {
			if (reads.has(path)) return reads.get(path);
			let content: string | undefined;
			try {
				content = readFileSync(path, "utf8");
			} catch {
				content = undefined;
			}
			reads.set(path, content);
			return content;
		},
		readBase: (path: string) => {
			if (!base) return undefined;
			if (baseReads.has(path)) return baseReads.get(path);
			const result = spawnSync("git", ["show", `${base}:${path}`], {
				encoding: "utf8",
			});
			const content = result.status === 0 ? result.stdout : undefined;
			baseReads.set(path, content);
			return content;
		},
		workspaces: readWorkspaces(),
	};
}

if (import.meta.url === `file://${process.argv[1]}`) {
	const args = process.argv.slice(2);
	if (args.length === 1 && args[0] === "--build-concurrency") {
		console.log(buildConcurrencyFromEnv());
		process.exit(0);
	}
	const input = readStdin();
	const baseArgument = args.find((arg) => arg.startsWith("--base="));
	const repo = readRepo(baseArgument?.slice("--base=".length));
	const shardArgs = args.filter((arg) => arg.startsWith("--shard"));
	const sharedArg = args.find((arg) => arg.startsWith("--parallel-shards="));
	const planShards = args.find((arg) => arg.startsWith("--plan-shards"));
	const targetSecondsArg = args.find((arg) =>
		arg.startsWith("--target-seconds="),
	);
	const targetSeconds =
		targetSecondsArg === undefined
			? MAIN_WORKSPACE_SHARD_TARGET_SECONDS
			: Number(
					/^--target-seconds=(\d+(?:\.\d+)?)$/u.exec(targetSecondsArg)?.[1],
				);
	const shardCap = Number(/^--plan-shards=(\d+)$/u.exec(planShards ?? "")?.[1]);
	if (planShards !== undefined && !(shardCap >= 1 && shardCap <= 64)) {
		console.error(
			"dependent-tests: invalid shard cap; expected --plan-shards=MAX, 1 to 64",
		);
		process.exit(2);
	}
	if (
		shardArgs.length > 1 ||
		(shardArgs.length === 1 && !/^--shard=\d+\/\d+$/u.test(shardArgs[0] ?? ""))
	) {
		console.error(
			"dependent-tests: invalid shard; expected --shard=INDEX/COUNT",
		);
		process.exit(2);
	}
	let plan = planDependentTests(
		input.split("\n"),
		repo,
		baseArgument === undefined
			? undefined
			: cliRootFileReader(baseArgument.slice("--base=".length)),
	);
	plan = alignPlanWithTurboAffectedFromEnv(plan, repo.workspaces);
	const whole = args.find((arg) => arg.startsWith("--whole-suites="));
	if (whole) {
		const count = Number(whole.split("=")[1]);
		if (!Number.isSafeInteger(count) || count < 1 || count > 8)
			throw new Error("Invalid suite assignment size");
		const durations = loadWorkspaceDurations();
		const shards = Array.from({ length: count }, (_, i) => i);
		const plans = shardTestPlans(
			plan,
			repo.workspaces,
			shards,
			shards.length,
			durations,
			turboTestGraph,
			repo,
		);
		const shared = sharedWorkspaceCommands(
			plans,
			turboTestGraph,
			buildConcurrencyFromEnv(),
			durations,
			repo,
			args.includes("--rivet-owner"),
		);
		for (const command of shared?.tests.flat() ?? [])
			if (command.wholeSuite) console.log(command.wholeSuite);
		process.exit(0);
	}
	if (sharedArg) {
		const matched = /^--parallel-shards=(\d+(?:,\d+)*)\/(\d+)$/u.exec(
			sharedArg,
		);
		const count = Number(matched?.[2]);
		const shards = matched?.[1]?.split(",").map(Number) ?? [];
		if (
			!(count >= 1 && count <= 64) ||
			shards.length < Math.min(2, count) ||
			new Set(shards).size !== shards.length ||
			shards.some((index) => index >= count) ||
			shardArgs.length ||
			planShards
		)
			throw new Error("invalid workspace shard batch");
		const durations = loadWorkspaceDurations();
		const plans = shardTestPlans(
			plan,
			repo.workspaces,
			shards,
			count,
			durations,
			turboTestGraph,
			repo,
			shards.length < count,
		);
		process.exitCode = await runWorkspaceShards(
			plans,
			shards,
			count,
			durations,
			repo,
		);
	}
	if (planShards !== undefined) {
		const durations = loadWorkspaceDurations();
		const count = planShardCount(
			plan,
			shardCap,
			targetSecondsArg
				? { targetSeconds, workspaces: repo.workspaces, durations, repo }
				: { durations, repo },
		);
		if (targetSecondsArg) {
			const units = expandShardUnits(
				plan,
				plan.mode === "all"
					? testWorkspaceUnits(plan, repo.workspaces)
					: planUnits(plan, repo.workspaces),
				durations,
				repo,
			);
			const peak = maxShardLoadSeconds(
				units,
				loadWorkspaceDurations(),
				count,
				(unit) => shardUnitSeconds(plan, unit, repo, durations),
			);
			console.error(
				`dependent-tests: balanced ${count} shard(s), peak ${peak.toFixed(1)}s (target ${targetSeconds}s)`,
			);
		}
		console.error(describePlan(plan));
		console.log(
			`[${Array.from({ length: count }, (_, index) => index).join(", ")}]`,
		);
		process.exit(0);
	}
	if (shardArgs.length === 1) {
		const match = /^--shard=(\d+)\/(\d+)$/u.exec(shardArgs[0] ?? "");
		if (!match) throw new Error("invalid workspace test shard");
		plan = shardTestPlan(
			plan,
			repo.workspaces,
			Number(match[1]),
			Number(match[2]),
			loadWorkspaceDurations(),
			turboTestGraph,
			repo,
		);
		console.log(`dependent-tests: shard ${match[1]}/${match[2]}`);
	}
	console.log(describePlan(plan));
	if (!sharedArg && args.includes("--run"))
		process.exit(
			runPlan(
				plan,
				args.filter(
					(arg) =>
						arg !== "--run" && arg !== baseArgument && !shardArgs.includes(arg),
				),
			),
		);
}
