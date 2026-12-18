import { pathToFileURL } from "node:url";
import { z } from "zod";
import {
	buildWorkspace,
	readWorkspace,
	type WorkspacePackage,
} from "../dev/build-workspace.mts";
import { turboConcurrencyArg } from "../lib/turbo-concurrency.ts";
import { spawnTurbo } from "./turbo-invoke.mts";

const root = "//#typecheck:root";
const graph = z.object({
	tasks: z.array(
		z.object({
			taskId: z.string(),
			task: z.string(),
			package: z.string(),
			directory: z.string(),
			dependencies: z.array(z.string()),
			outputs: z.array(z.string()).nullable(),
			command: z.string(),
			cache: z.object({ status: z.enum(["MISS", "HIT"]) }),
		}),
	),
});

export function rootBuildPlan(
	dryRunJson: string,
	workspace: readonly WorkspacePackage[],
	target: "typecheck:root" | "build",
) {
	const parsed = graph.safeParse(JSON.parse(dryRunJson));
	if (!parsed.success) return;
	const { tasks } = parsed.data;
	const ids = new Set(tasks.map((task) => task.taskId));
	if (
		ids.has(root) !== (target === "typecheck:root") ||
		ids.size !== tasks.length
	)
		return;
	const byName = new Map(workspace.map((pkg) => [pkg.name, pkg]));
	const internal: WorkspacePackage[] = [];
	const external: string[] = [];
	for (const task of tasks) {
		if (task.dependencies.some((dep) => dep === root || !ids.has(dep))) return;
		if (task.taskId === root) {
			if (
				task.cache.status !== "MISS" ||
				task.task !== "typecheck:root" ||
				task.package !== "//" ||
				task.outputs !== null
			)
				return;
			continue;
		}
		const pkg = byName.get(task.package);
		if (
			!pkg ||
			pkg.dir !== task.directory ||
			task.task !== "build" ||
			task.taskId !== `${pkg.name}#build` ||
			task.outputs?.length !== 1 ||
			task.outputs[0] !== "dist/**"
		)
			return;
		if (pkg.dir.startsWith("external/")) {
			if (task.dependencies.length) return;
			external.push(pkg.name);
		} else {
			if (
				task.cache.status !== "MISS" ||
				!pkg.steps.configs.length ||
				pkg.steps.pre.length ||
				task.command !==
					[
						...pkg.steps.configs.map((config) => `tsrs -p ${config}`),
						...pkg.steps.post,
					].join(" && ") ||
				task.dependencies.some(
					(dep) => !pkg.dependencies.includes(dep.slice(0, -"#build".length)),
				)
			)
				return;
			internal.push(pkg);
		}
	}
	if (internal.length) return { internal, external };
}

function turbo(...args: string[]) {
	const result = spawnTurbo(["run", ...args], process.env);
	if (result.stderr) process.stderr.write(result.stderr);
	if (result.error || result.status !== 0) {
		if (result.stdout) process.stderr.write(result.stdout);
		throw (
			result.error ??
			new Error(`Turbo ${args[0]} failed with status ${result.status}`)
		);
	}
	return result.stdout;
}

async function run(target: string | undefined, filters: string[]) {
	if (target !== "build" && target !== "typecheck:root")
		throw new Error("Expected build or typecheck:root");
	if (
		target === "build"
			? !filters.length ||
				filters.some((filter) => !/^--filter=@hobo\/[a-z0-9-]+$/u.test(filter))
			: filters.length > 0
	)
		throw new Error("Only the root test build accepts package filters");
	const started = performance.now();
	const concurrency = turboConcurrencyArg();
	const flags = ["--output-logs=new-only", concurrency];
	const budget = concurrency.slice("--concurrency=".length);
	const plan =
		process.env.HOBO_CI_BATCH_BUILD === "1" && /^[1-9]\d*$/u.test(budget)
			? rootBuildPlan(
					turbo(target, ...filters, "--dry=json"),
					readWorkspace(process.cwd(), true),
					target,
				)
			: undefined;
	if (!plan) {
		process.stdout.write(
			turbo(
				target,
				...filters,
				"--output-logs=new-only",
				...(target === "build" ? [] : [concurrency]),
			),
		);
		return;
	}
	const { internal, external } = plan;
	console.log(
		`Root ${target} prerequisites: ${internal.length} TSRS projects, ${external.length} native builds`,
	);
	if (external.length)
		process.stdout.write(
			turbo("build", ...external.map((name) => `--filter=${name}`), ...flags),
		);
	await buildWorkspace({
		workspace: internal,
		packages: internal.map((pkg) => pkg.name),
		builders: Number(budget),
	});
	console.log(
		`Root ${target} prerequisites complete in ${((performance.now() - started) / 1000).toFixed(2)}s`,
	);
	if (target === "build") return;
	process.stdout.write(
		turbo(target, "--only", "--cache=local:,remote:", ...flags),
	);
	console.log(
		`Root typecheck including prerequisites: ${((performance.now() - started) / 1000).toFixed(2)}s`,
	);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
	await run(process.argv[2], process.argv.slice(3));
