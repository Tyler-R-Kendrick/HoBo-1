import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { readWorkspace, selectBuild } from "../dev/build-workspace.mts";
import { selectRelevantChecks } from "../dev/relevant-check-policy.ts";
import {
	type AffectedLanes,
	affectedLanes,
	cliRootFileReader,
	mainGateScope,
} from "./affected-lanes.mts";
import { loadLanes, type Plan } from "./ci-lanes.mts";
import {
	planDependentTests,
	planUnits,
	readRepo,
	shardTestPlan,
	type TestPlan,
} from "./dependent-tests.mts";
import { remainingLanes } from "./workflow.mts";

import { buildsCliWorkspace } from "./workspace-test-durations.mts";

const ROOT_CHECKS = new Set([
	"architecture:guard",
	"case:check",
	"design:lint",
	"docs:coverage",
	"docs:freshness",
	"konsistent",
	"licenses:check",
	"lint:all",
	"lint:code",
	"lint:docs:changed",
	"lint:shell:changed",
	"lint:slop:changed",
	"plans:guard",
	"secrets:guard",
	"skills:mirror-check",
	"source:guard",
	"standards:check",
]);

const DATA_LIVE_BUILDS = [
	"@hobo/data-core",
	"@hobo/data-sqlite",
	"@hobo/data-node-sqlite",
	"@hobo/data-postgres",
	"@hobo/data-mongodb",
	"@hobo/trails",
	"@hobo/economics-broker",
];

const DATA_LIVE_TESTS = DATA_LIVE_BUILDS.filter(
	(name) => name !== "@hobo/data-node-sqlite",
);

export function groupShardPlans(
	plan: TestPlan,
	lanes: readonly string[],
	workspaces: Parameters<typeof shardTestPlan>[1],
	repo: Parameters<typeof shardTestPlan>[6],
): TestPlan[] {
	const shards = lanes
		.map((lane) => /^workspace-tests:(\d+)\/(\d+)$/u.exec(lane))
		.filter((match) => match !== null)
		.map((match) => ({ index: Number(match[1]), count: Number(match[2]) }));
	const count = shards[0]?.count;
	if (
		count === undefined ||
		shards.length >= count ||
		shards.some((shard) => shard.count !== count)
	)
		return [plan];
	return shards.map(({ index }) =>
		shardTestPlan(plan, workspaces, index, count, undefined, undefined, repo),
	);
}

function shardPlanUnits(plan: TestPlan): string[] {
	if (plan.mode === "all") throw new Error("a shard plan is always scoped");
	return [
		...plan.full,
		...plan.subsets.keys(),
		...(plan.vitestShards?.keys() ?? []),
	];
}

const AFFECTED_TASKS = [
	"build",
	"typecheck",
	"lint",
	"test:unit",
	"test:schema",
	"test:contract:consumer",
];

type TurboTasks = Record<string, { dependsOn?: string[] }>;

export function affectedInstallSeeds(
	lanes: AffectedLanes,
	workspaces: ReturnType<typeof readWorkspace>,
	tasksFor: (dir: string) => TurboTasks = packageTurboTasks,
	rootTasks: TurboTasks = packageTurboTasks("."),
): string[] | undefined {
	if (lanes.mode === "all") return undefined;
	const byDir = new Map(workspaces.map(({ dir, name }) => [dir, name]));
	const byName = new Map(workspaces.map((pkg) => [pkg.name, pkg]));
	const roots = ["@hobo/ci-dagger"];
	if (lanes.mode === "filtered")
		for (const filter of lanes.filters) {
			const name = byDir.get(filter.replace(/^--filter=\.\//u, ""));
			if (!name) return undefined;
			roots.push(name);
		}
	const selected = new Set(roots);
	const prerequisites = (name: string, tasks: readonly string[]) => {
		const pkg = byName.get(name);
		if (!pkg) return undefined;
		const local = tasksFor(pkg.dir);
		const found: string[] = [];
		for (const task of tasks)
			for (const entry of [
				rootTasks[task],
				rootTasks[`${name}#${task}`],
				local[task],
			])
				for (const dep of entry?.dependsOn ?? []) {
					if (!dep.includes("#")) continue;
					const [workspace, step] = dep.split("#");
					if (!workspace || !byName.has(workspace) || step !== "build")
						return undefined;
					found.push(workspace);
				}
		return found;
	};
	for (const name of roots) {
		const found = prerequisites(name, AFFECTED_TASKS);
		if (!found) return undefined;
		for (const workspace of found) selected.add(workspace);
	}
	for (let size = 0; size !== selected.size; ) {
		size = selected.size;
		for (const { name } of selectBuild(workspaces, [...selected], true)) {
			const found = prerequisites(name, ["build"]);
			if (!found) return undefined;
			for (const workspace of found) selected.add(workspace);
		}
	}
	return [...selected];
}

function packageTurboTasks(dir: string): TurboTasks {
	const file = dir === "." ? "turbo.json" : `${dir}/turbo.json`;
	return existsSync(file)
		? (JSON.parse(readFileSync(file, "utf8")).tasks ?? {})
		: {};
}

export function needsWorkspaceLockfile(plan: TestPlan): boolean {
	if (plan.mode === "all") return true;
	const cli = "apps/cli";
	return (
		plan.full.includes(cli) ||
		(plan.subsets.get(cli)?.some(buildsCliWorkspace) ??
			plan.vitestShards?.has(cli) ??
			false)
	);
}

function addProvider(seeds: Set<string>, id: string) {
	seeds.add("@hobo/economics-broker");
	seeds.add("@hobo/economics-pricing");
	seeds.add("@hobo/bindles");
	switch (id) {
		case "aws-emulator":
			seeds.add("@hobo/yard-aws");
			seeds.add("@hobo/economics-dispatcher");
			break;
		case "cloudflare-container":
		case "cloudflare-workerd":
			if (id === "cloudflare-workerd") seeds.add("@hobo/economics-dispatcher");
			seeds.add("@hobo/yard-cloudflare");
			seeds.add("@hobo/runtime-wit");
			break;
		default:
			throw new Error(`Unknown provider lane: ${id}`);
	}
}

export function providerInstallDirs(id: string): string[] {
	const workspaces = readWorkspace(process.cwd());
	const seeds = new Set<string>();
	addProvider(seeds, id);
	const dirs = workspaceInstallDirs(workspaces, seeds, []);
	if (!dirs) throw new Error(`Missing workspace for provider lane: ${id}`);
	return dirs;
}

export function verificationInstallDirs(
	plan: Pick<Plan, "planned">,
	base: string,
	event: "pull_request" | "merge_group",
): string[] | undefined {
	const files = execFileSync(
		"git",
		["diff", "--name-only", "-z", base, "HEAD"],
		{
			encoding: "utf8",
		},
	)
		.split("\0")
		.filter(Boolean);
	if (
		files.some((file) => file === "package.json" || file.startsWith("scripts/"))
	)
		return undefined;
	const inventory = new Map(loadLanes().map((lane) => [lane.id, lane]));
	const workspaces = readWorkspace(process.cwd());
	const names = new Set(workspaces.map(({ name }) => name));
	const seeds = new Set<string>();
	const testsByDir = new Set<string>();
	const readRoot = cliRootFileReader(base);
	const laneIds = new Set<string>();
	const remaining = remainingLanes(event, base, plan.planned.join(","));
	for (const lane of remaining.split(",").filter(Boolean)) {
		const id = lane.split(":")[0];
		if (id !== undefined) laneIds.add(id);
	}
	for (const id of laneIds) {
		const lane = inventory.get(id);
		if (!lane) return undefined;
		if (!lane.needs.install) continue;
		switch (id) {
			case "pricing-gate":
			case "workspace-tests": {
				if (process.env.HOBO_TURBO_USE_AFFECTED === "1") return undefined;
				const repo = readRepo(base);
				const units = [];
				if (id === "pricing-gate") {
					if (
						remaining
							.split(",")
							.filter((lane) => lane.startsWith(id))
							.join() !== "pricing-gate:1/2"
					)
						return undefined;
					const rivet = workspaces.find(
						({ name }) => name === "@hobo/iac-alchemy-rivet",
					);
					if (!rivet) return undefined;
					units.push(rivet.dir);
				} else {
					if (
						affectedLanes(files, undefined, repo.laneGlobs, readRoot).mode ===
						"all"
					)
						return undefined;
					const tests = planDependentTests(files, repo, readRoot);
					const plans = groupShardPlans(
						tests,
						remaining.split(","),
						repo.workspaces,
						repo,
					);
					if (plans.some(needsWorkspaceLockfile)) return undefined;
					units.push(
						...(plans[0] === tests
							? planUnits(tests, repo.workspaces)
							: plans.flatMap(shardPlanUnits)),
					);
				}
				for (const dir of units) testsByDir.add(dir);
				break;
			}
			case "aws-emulator":
			case "cloudflare-container":
			case "cloudflare-workerd":
				addProvider(seeds, id);
				break;
			case "release-integration":
				seeds.add("@hobo/cli");
				break;
			case "data-live": {
				for (const name of DATA_LIVE_BUILDS) {
					if (!names.has(name)) return undefined;
					seeds.add(name);
				}
				for (const name of DATA_LIVE_TESTS) {
					const dir = workspaces.find((entry) => entry.name === name)?.dir;
					if (!dir) return undefined;
					testsByDir.add(dir);
				}
				break;
			}
			case "pr-affected": {
				const affected = affectedInstallSeeds(
					affectedLanes(files, undefined, undefined, readRoot),
					workspaces,
				);
				if (!affected) return undefined;
				for (const name of affected) seeds.add(name);
				break;
			}
			case "pr-gate-validation": {
				seeds.add("@hobo/cli");
				seeds.add("@hobo/agent-skills");
				if (files.length === 0) break;
				if (mainGateScope(files, undefined, readRoot).mode === "repo-wide")
					return undefined;
				const { checks } = selectRelevantChecks({
					base,
					files,
					promotion: true,
					workspaceTestsCoveredExternally: true,
					pluginCheckCoveredExternally: true,
					formatCoveredExternally: event === "pull_request",
				});
				for (const { command, args, installWorkspaces } of checks) {
					if (command !== "pnpm") return undefined;
					if (args[0] === "run" && ROOT_CHECKS.has(args[1] ?? "")) continue;
					if (
						args[0] === "run" &&
						(args[1] === "test:component" || args[1] === "test:dom")
					) {
						const category = args[1].slice("test:".length);
						if (
							!existsSync(`test/${category}`) &&
							!existsSync(`tests/${category}`)
						)
							continue;
					}
					if (!installWorkspaces?.length) return undefined;
					for (const name of installWorkspaces) {
						if (!names.has(name)) return undefined;
						seeds.add(name);
					}
				}
				break;
			}
			default:
				return undefined;
		}
	}
	return workspaceInstallDirs(workspaces, seeds, testsByDir);
}

export function workspaceInstallDirs(
	workspaces: ReturnType<typeof readWorkspace>,
	builds: Iterable<string>,
	testsByDir: Iterable<string>,
): string[] | undefined {
	const namesByDir = new Map(workspaces.map(({ dir, name }) => [dir, name]));
	const root: {
		dependencies?: Record<string, string>;
		devDependencies?: Record<string, string>;
		optionalDependencies?: Record<string, string>;
	} = JSON.parse(readFileSync("package.json", "utf8"));
	const names = new Set(workspaces.map(({ name }) => name));
	const seeds = new Set(
		Object.keys({
			...root.dependencies,
			...root.devDependencies,
			...root.optionalDependencies,
		}).filter((name) => names.has(name)),
	);
	for (const prerequisite of ["ts-autocode-training", "@hobo/runtime-core"])
		if (names.has(prerequisite)) seeds.add(prerequisite);
	const tasks: Record<string, { dependsOn?: string[] }> =
		JSON.parse(readFileSync("turbo.json", "utf8")).tasks ?? {};
	for (const build of builds) {
		if (!names.has(build)) return undefined;
		seeds.add(build);
	}
	for (const dir of testsByDir) {
		const name = namesByDir.get(dir);
		if (!name) return undefined;
		seeds.add(name);
		if (name === "@hobo/site") seeds.add("@hobo/schema-tools");
		if (name === "@hobo/cli") {
			for (const fixture of ["@hobo/example-hello-bindle", "@hobo/cd-vercel"]) {
				if (!names.has(fixture)) return undefined;
				seeds.add(fixture);
			}
		}
		const overrides: typeof tasks = !existsSync(`${dir}/turbo.json`)
			? {}
			: (JSON.parse(readFileSync(`${dir}/turbo.json`, "utf8")).tasks ?? {});
		for (const entry of [tasks.test, tasks[`${name}#test`], overrides.test]) {
			for (const dep of entry?.dependsOn ?? []) {
				if (!dep.includes("#")) continue;
				const [workspace, task] = dep.split("#");
				if (!workspace || !names.has(workspace) || task !== "build")
					return undefined;
				seeds.add(workspace);
			}
		}
	}
	return seeds.size === 0
		? ["."]
		: [
				".",
				...selectBuild(workspaces, [...seeds], true).map(
					({ dir }) => `./${dir}`,
				),
			];
}
