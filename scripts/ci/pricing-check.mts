import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { buildWorkspace, readWorkspace } from "../dev/build-workspace.mts";

import {
	changedFiles,
	loadLanes,
	onlyProviderTests,
	unrelatedCliInputs,
} from "./ci-lanes.mts";
import { workspaceInstallDirs } from "./verification-install-scope.mts";

export function pricingPushRequired(
	changed: readonly string[] | null,
	readBefore: (file: string) => string,
) {
	const lane = loadLanes().find((l) => l.id === "pricing-gate");
	return (
		!changed ||
		!lane ||
		(!onlyProviderTests(changed) &&
			!unrelatedCliInputs(lane, changed, readBefore))
	);
}

type Task = {
	task: string;
	taskId: string;
	dependencies: string[];
	cache?: { status: string };
};
export function coldBuildProjects(tasks: Task[]): string[] {
	const builds = tasks.filter((t) => t.task === "build");
	const ids = new Set(builds.map((t) => t.taskId));
	if (
		!builds.length ||
		builds.some((t) => t.cache?.status !== "MISS") ||
		tasks.some(
			(t) =>
				!["build", "test"].includes(t.task) ||
				t.dependencies.some((dep) => !ids.has(dep)),
		)
	)
		return [];
	return builds.map((t) => t.taskId.split("#")[0] ?? "");
}

export function integrationProjects(filters: readonly string[]) {
	return filters.includes("--filter=@hobo/economics-pricing")
		? [
				"@hobo/bindles",
				"@hobo/runtime-local",
				"@hobo/iac-alchemy-rivet",
				"@hobo/economics-broker",
			]
		: [];
}

function validFilters(filters: readonly string[], validation = false): boolean {
	return (
		filters.length > 0 &&
		(!validation || filters.includes("--filter=@hobo/economics-pricing")) &&
		filters.every(
			(s) =>
				/^--filter=@hobo\/[a-z0-9-]+$/u.test(s) ||
				(validation && /^--filter=!@hobo\/[a-z0-9-]+$/u.test(s)),
		)
	);
}

export const validationFilters = [
	"--filter=@hobo/economics-pricing",
	"--filter=@hobo/economics-broker",
	"--filter=@hobo/control-plane",
	"--filter=@hobo/core",
	"--filter=@hobo/runtime-core",
	"--filter=@hobo/runtime-rivet",
	"--filter=@hobo/testing-conformance",
	"--filter=@hobo/runtime-wit",
	"--filter=@hobo/iac-alchemy-contracts",
	"--filter=@hobo/iac-alchemy",
	"--filter=@hobo/economics-dispatcher",
	"--filter=@hobo/data-events",
	"--filter=@hobo/manifest-provider",
] as const;

export function isolatedPricingInstallDirs(
	lane: string,
	files: readonly string[] | null,
) {
	if (
		!files?.length ||
		files.some(
			(path) =>
				path.startsWith("packages/internal/providers/iac/") ||
				/(?:^|\/)(?:package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|turbo\.json)$/u.test(
					path,
				),
		)
	)
		return undefined;
	if (lane === "pricing-gate:0/2")
		return pricingInstallDirs(validationFilters.join(" "));
	if (lane === "pricing-gate:1/2")
		return pricingInstallDirs("--filter=@hobo/iac-alchemy-rivet");
	return undefined;
}

export function pricingInstallDirs(input: string): string[] | undefined {
	const filters = input.trim().split(/\s+/u);
	if (!validFilters(filters)) return undefined;
	const workspaces = readWorkspace();
	const dirs = new Map(workspaces.map(({ name, dir }) => [name, dir]));
	const tests = [];
	for (const filter of filters) {
		const dir = dirs.get(filter.slice("--filter=".length));
		if (!dir) return undefined;
		tests.push(dir);
	}
	const prerequisites = ["@hobo/runtime-wasm", ...integrationProjects(filters)];
	if (filters.includes("--filter=@hobo/economics-pricing"))
		prerequisites.push("@hobo/ci-gh-actions");
	return workspaceInstallDirs(workspaces, prerequisites, tests);
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	if (process.argv[2] === "--targets") {
		console.log(validationFilters.join(" "));
		process.exit(0);
	}
	if (process.argv[2] === "--scope") {
		const base = process.env.PUSH_BASE ?? "";
		if (!process.env.GITHUB_OUTPUT) throw new Error("Missing scope output");
		const required = pricingPushRequired(changedFiles(base), (file) =>
			execFileSync("git", ["show", `${base}:${file}`], { encoding: "utf8" }),
		);
		appendFileSync(process.env.GITHUB_OUTPUT, `required=${required}\n`);
		process.exit(0);
	}
	const validation = process.argv[2] === "--validation";
	const filters = process.argv.slice(validation ? 3 : 2);
	if (!validFilters(filters, validation))
		throw new Error("Missing or invalid pricing workspace");
	const rivet =
		filters.length === 1 && filters[0] === "--filter=@hobo/iac-alchemy-rivet";
	const integration = integrationProjects(filters);
	if (validation) integration.push("@hobo/control-plane");
	const args = ["exec", "turbo", "run", "build", "test", ...filters];
	const { tasks } = JSON.parse(
		execFileSync("pnpm", [...args, "--dry=json"], {
			maxBuffer: 64 * 1024 * 1024,
			encoding: "utf8",
		}),
	);
	const packages = coldBuildProjects(tasks);
	const workers = Math.max(
		1,
		Math.min(
			availableParallelism(),
			Number(process.env.HOBO_TEST_MAX_WORKERS) || 1,
		),
	);
	console.time("Pricing build");
	if (packages.length)
		await buildWorkspace({
			packages: [...packages, ...integration],
			builders: Math.min(workers, 4),
			verifyGenerated: true,
		});
	else if (integration.length)
		execFileSync(
			"pnpm",
			[
				"exec",
				"turbo",
				"run",
				"build",
				...(validation ? ["--concurrency=1"] : []),
				...integration.map((p) => `--filter=${p}`),
			],
			{ stdio: "inherit" },
		);
	console.timeEnd("Pricing build");
	if (rivet) {
		execFileSync("bash", ["scripts/ci/lanes/pricing-gate.sh"], {
			stdio: "inherit",
			env: {
				...process.env,
				LANE_TMP: mkdtempSync(join(tmpdir(), "pricing-")),
				LANE_SHARD: "1",
				LANE_SHARDS: "2",
				HOBO_PRICING_BUILT: packages.length ? "1" : "",
			},
		});
		process.exit(0);
	}
	const command = packages.length
		? [
				"exec",
				"turbo",
				"run",
				"test",
				"--only",
				"--cache=local:,remote:",
				...filters,
			]
		: args;
	const jobs =
		validation && !packages.length ? 1 : Math.min(2, workers, filters.length);
	execFileSync("pnpm", [...command, "--continue", `--concurrency=${jobs}`], {
		stdio: "inherit",
		env: {
			...process.env,
			HOBO_TEST_MAX_WORKERS: String(Math.floor(workers / jobs)),
		},
	});
}
