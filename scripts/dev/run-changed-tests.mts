import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import { availableParallelism } from "node:os";
import { basename, dirname, join, posix, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { readWorkspaces } from "../ci/job-scope.mts";
import { packagesScriptsTestsImport } from "../ci/scripts-test-imports.mts";
import { commandForPlatform, sanitizeNodeOptions } from "../lib/env.ts";
import { GIT_OUTPUT_MAX_BUFFER } from "../lib/git-output.ts";
import { gitEnvironment } from "../lib/pins-git-core.ts";
import {
	readMergeHeads,
	stagedChangedFileRecords,
} from "../lib/staged-merge-files.mts";
import { isNodeTestFile } from "../lib/unit-test-selection.ts";
import {
	type AffectedResult,
	type AffectedTests,
	type Change,
	type ChangeKind,
	describeSelection,
	parseVitestScript,
	planTestSelection,
	type SelectionPlan,
	type SelectionUnit,
	type SelectionWorkspace,
	workspaceOf,
} from "./test-selection.mts";

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const optionValue = (name: string) =>
	args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);
const staged = flag("--staged");
const explain = flag("--explain");
const json = flag("--json");
const watch = flag("--watch");
const base = optionValue("--base") ?? process.env.HOBO_CHECK_BASE;
const root = process.cwd();
const TEST_FILE = /\.(?:test|spec)\.(?:[cm]?[jt]s|[jt]sx)$/u;
const SKIPPED = /^(?:external|node_modules)\/|\/node_modules\//u;

function tryGit(gitArgs: readonly string[]) {
	return spawnSync("git", gitArgs, {
		encoding: "utf8",
		maxBuffer: GIT_OUTPUT_MAX_BUFFER,
	});
}

function git(gitArgs: readonly string[]): string {
	const result = tryGit(gitArgs);
	if (result.status !== 0) {
		console.error(
			`fail  test selection — git ${gitArgs.join(" ")} failed: ${result.stderr.trim()}`,
		);
		process.exit(2);
	}
	return result.stdout;
}

const entries = (text: string) =>
	text.split("\0").filter((entry) => entry !== "");

function kindOf(status: string): ChangeKind {
	if (status.startsWith("D")) return "deleted";
	if (status.startsWith("A")) return "added";
	return "modified";
}

export function mergeScopedStagedChanges(cwd: string): Change[] | undefined {
	if (readMergeHeads(cwd).length === 0) return undefined;
	const records = stagedChangedFileRecords(cwd);
	if (records === undefined) return undefined;
	return records
		.filter((record) => !SKIPPED.test(record.path))
		.map((record) => ({ path: record.path, kind: kindOf(record.status) }));
}

export function collectChanges(): Change[] {
	if (staged && readMergeHeads(root).length > 0) {
		const scoped = mergeScopedStagedChanges(root);
		if (scoped === undefined) {
			console.error(
				"fail  test selection — git could not list the staged merge files, so no test was selected.",
			);
			process.exit(2);
		}
		return scoped;
	}
	const changes = new Map<string, ChangeKind>();
	const since =
		base === undefined
			? "HEAD"
			: tryGit(["merge-base", base, "HEAD"]).stdout?.trim() || base;
	const diffArgs = staged
		? ["diff", "--cached", "--name-status", "--no-renames", "-z"]
		: ["diff", "--name-status", "--no-renames", "-z", since];
	const fields = entries(git(diffArgs));
	for (let index = 0; index + 1 < fields.length; index += 2) {
		const status = fields[index] ?? "";
		const path = fields[index + 1] ?? "";
		if (!SKIPPED.test(path)) changes.set(path, kindOf(status));
	}
	if (!staged)
		for (const path of entries(
			git(["ls-files", "-z", "--others", "--exclude-standard"]),
		))
			if (!SKIPPED.test(path)) changes.set(path, "added");
	return [...changes].map(([path, kind]) => ({ path, kind }));
}

function selectionWorkspaces(): SelectionWorkspace[] {
	const listed = existsSync("pnpm-workspace.yaml") ? readWorkspaces() : [];
	const dirs = listed.some((workspace) => workspace.dir === ".")
		? listed
		: [...listed, { dir: ".", name: "hobo-design", dependencies: [] }];
	return dirs.map((workspace) => {
		let scripts: Readonly<Record<string, string>> = {};
		try {
			const manifest: { scripts?: Record<string, string> } = JSON.parse(
				readFileSync(join(workspace.dir, "package.json"), "utf8"),
			);
			scripts = manifest.scripts ?? {};
		} catch {
			scripts = {};
		}
		const dedicatedConfigs = ownConfigs(workspace.dir);
		const selected: SelectionWorkspace = {
			dir: workspace.dir,
			name: workspace.name,
			testScript: scripts.test,
			hasDist: existsSync(join(workspace.dir, "dist")),
			ownConfigs: dedicatedConfigs,
			configInputs: configInputs(workspace.dir),
			ownedConfigInputs: configOwners(dedicatedConfigs),
		};
		if (
			scripts.pretest &&
			scopedPrerequisites(scripts.pretest) &&
			scripts.posttest === undefined
		)
			return { ...selected, runPretest: true };
		const lifecycle = lifecycleOf(scripts);
		if (lifecycle === undefined) return selected;
		return { ...selected, lifecycle };
	});
}

const ENSURE_BUILT =
	/^node --experimental-strip-types (?:\.\.\/)+scripts\/dev\/ensure-built\.mts$/u;

export function scopedPrerequisites(pretest: string): boolean {
	const [first, ...steps] = pretest.split(" && ");
	return (
		ENSURE_BUILT.test(first ?? "") &&
		steps.length > 0 &&
		steps.every(
			(step) =>
				step ===
					"node --experimental-strip-types test/ensure-integration-built.mts" ||
				/^(?:tsc|tsrs) --noEmit -p tsconfig\.[\w-]+\.json$/u.test(step),
		)
	);
}

export function lifecycleOf(
	scripts: Readonly<Record<string, string>>,
): string | undefined {
	if (scripts.posttest !== undefined) return "it has a posttest script";
	if (scripts.pretest !== undefined && !ENSURE_BUILT.test(scripts.pretest))
		return "it has a pretest script beyond ensure-built";
	return undefined;
}

const VITEST_CONFIG = /^vitest(?:\.[\w-]+)?\.config\.[cm]?[jt]s$/u;
const RELATIVE_IMPORT = /\bfrom\s+["'](\.{1,2}\/[^"']+)["']/gu;

function configInputs(dir: string): string[] {
	if (dir === ".") return [];
	let configs: string[];
	try {
		configs = readdirSync(dir).filter((name) => VITEST_CONFIG.test(name));
	} catch {
		return [];
	}
	const inputs = new Set<string>();
	for (const config of configs) {
		const text = readFileSync(join(dir, config), "utf8");
		for (const match of text.matchAll(RELATIVE_IMPORT)) {
			const target = posix.normalize(
				posix.join(posix.dirname(config), match[1] ?? ""),
			);
			for (const candidate of [target, target.replace(/\.(m?)js$/u, ".$1ts")])
				if (existsSync(join(dir, candidate))) inputs.add(candidate);
		}
	}
	return [...inputs];
}

const RELEASE_INTEGRATION_CONFIG = "vitest.release-integration.config.ts";

const RELEASE_INTEGRATION_TEST_LIST =
	"test/support/release-integration-test-files.ts";
const CI_E2E_CONFIG = "vitest.ci-e2e.config.ts";

function configOwners(configs: ReadonlyMap<string, readonly string[]>) {
	const owners = new Map<string, string[]>();
	for (const config of configs.keys()) owners.set(config, [config]);
	if (configs.has(RELEASE_INTEGRATION_CONFIG))
		owners.set(RELEASE_INTEGRATION_TEST_LIST, [RELEASE_INTEGRATION_CONFIG]);
	return owners;
}

function ownConfigs(dir: string): ReadonlyMap<string, readonly string[]> {
	const list = join(dir, RELEASE_INTEGRATION_TEST_LIST);
	const configs = new Map<string, readonly string[]>();
	if (existsSync(join(dir, RELEASE_INTEGRATION_CONFIG)) && existsSync(list))
		configs.set(
			RELEASE_INTEGRATION_CONFIG,
			[...readFileSync(list, "utf8").matchAll(/"(test\/[^"]+)"/gu)].map(
				(match) => match[1] ?? "",
			),
		);
	if (
		existsSync(join(dir, CI_E2E_CONFIG)) &&
		existsSync(join(dir, "e2e/ci.test.ts"))
	)
		configs.set(CI_E2E_CONFIG, ["e2e/ci.test.ts"]);
	return configs;
}

const BINARY_SOURCE = /\/src\/bin\/[^/]+\.ts$/u;

function selectionRoots() {
	const files = [
		...new Set([
			...entries(git(["ls-files", "-z"])),
			...entries(git(["ls-files", "-z", "--others", "--exclude-standard"])),
		]),
	].filter(
		(path) =>
			(TEST_FILE.test(path) || BINARY_SOURCE.test(path)) &&
			!SKIPPED.test(path) &&
			existsSync(path),
	);
	return {
		tests: files.filter((path) => TEST_FILE.test(path)),
		binaries: files.filter(
			(path) => BINARY_SOURCE.test(path) && !TEST_FILE.test(path),
		),
	};
}

export function withBinaryReaders(
	affected: AffectedTests,
	binaries: readonly string[],
	read: (path: string) => string,
): AffectedTests {
	return (tests, changes) => {
		const graph = affected([...tests, ...binaries], changes);
		const hits = new Set(graph.files);
		for (const entry of binaries) {
			const workspace = entry.slice(0, entry.lastIndexOf("/src/bin/") + 1);
			const reached = hits.delete(entry);
			if (
				!reached &&
				!changes.includes(entry) &&
				!(
					graph.opaque.includes(entry) &&
					changes.some((path) => path.startsWith(workspace))
				)
			)
				continue;
			const source = entry.slice(workspace.length);
			const built = source.replace(/^src\//u, "dist/").replace(/\.ts$/u, ".js");
			for (const test of tests) {
				if (!test.startsWith(workspace) || hits.has(test)) continue;
				const text = read(test).replace(/["']\s*,\s*["']/gu, "/");
				if (text.includes(built) || text.includes(source)) hits.add(test);
			}
		}
		return { files: [...hits], opaque: graph.opaque };
	};
}

export function nestedPackages(
	files: readonly string[],
	workspaces: readonly SelectionWorkspace[],
): string[] {
	const members = new Set(workspaces.map((workspace) => workspace.dir));
	return files
		.filter((path) => basename(path) === "package.json" && !SKIPPED.test(path))
		.map((path) => dirname(path))
		.filter((dir) => !members.has(dir))
		.sort();
}

type SovraResolveOptions = Readonly<{
	extensions: readonly string[];
	extensionAlias: Readonly<Record<string, readonly string[]>>;
	conditionNames: readonly string[];
}>;

function sovraAffected(): AffectedTests | undefined {
	try {
		const { getAffected } = createRequire(import.meta.url)("sovra") as {
			getAffected: (
				tests: string[],
				changes: string[],
				options: SovraResolveOptions,
				ignoreTypeImports: boolean,
				requireAliases: string[],
			) => { files: string[]; errors?: string[] };
		};
		const options: SovraResolveOptions = {
			extensions: [
				".ts",
				".tsx",
				".mts",
				".cts",
				".js",
				".mjs",
				".cjs",
				".json",
			],
			extensionAlias: {
				".js": [".ts", ".tsx", ".js"],
				".mjs": [".mts", ".mjs"],
				".cjs": [".cts", ".cjs"],
			},
			conditionNames: ["import", "node", "default", "require"],
		};
		const absolute = (path: string) =>
			path.startsWith("npm:") ? path : resolve(root, path);
		return (tests, changes): AffectedResult => {
			const result = getAffected(
				tests.map(absolute),
				changes.map(absolute),
				options,
				true,
				["vi.importActual", "vi.importMock", "vi.mock", "vi.doMock"],
			);
			return {
				files: result.files.map((file) => relativeToRoot(file)),
				opaque: opaqueFiles(result.errors ?? []),
			};
		};
	} catch (cause) {
		console.error(
			`test selection: sovra is unavailable here (${cause instanceof Error ? cause.message : String(cause)})`,
		);
		return undefined;
	}
}

function relativeToRoot(path: string): string {
	return path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path;
}

const UNRESOLVED_MODULE = /Cannot find module '([^']+)'/u;
const ERROR_FILE = /^\[([^\]]+)\]|,-\[([^:\]]+):\d+/mu;

export function opaqueFiles(errors: readonly string[]): string[] {
	const files = new Set<string>();
	for (const error of errors) {
		const module = UNRESOLVED_MODULE.exec(error)?.[1];
		if (module !== undefined && isBuiltin(module)) continue;
		const match = ERROR_FILE.exec(error);
		const file = match?.[1] ?? match?.[2];
		if (file !== undefined) files.add(relativeToRoot(file));
	}
	return [...files].sort();
}

const ROOT_TESTS = /^(?:scripts|test)\//u;
const DOC = /\.(?:md|mdx|txt)$/u;

function mentioning(tests: readonly string[]) {
	const contents = new Map<string, string>();
	const read = (test: string) => {
		const cached = contents.get(test);
		if (cached !== undefined) return cached;
		const text = readFileSync(test, "utf8");
		contents.set(test, text);
		return text;
	};
	const rootTests = tests.filter((test) => ROOT_TESTS.test(test));
	return (path: string): string[] => {
		const needle =
			DOC.test(path) && dirname(path) !== "." ? path : basename(path);
		return rootTests.filter((test) => read(test).includes(needle));
	};
}

export function withScriptTestBuilds(
	plan: SelectionPlan,
	workspaces: readonly SelectionWorkspace[],
	imports: (files: ReadonlySet<string>) => readonly string[],
): SelectionPlan {
	if (plan.mode !== "selected") return plan;
	const files = new Set(
		plan.units
			.filter((unit) => unit.workspace === ".")
			.flatMap((unit) => unit.files)
			.filter((file) => /^scripts\/test\/[^/]+\.test\.ts$/u.test(file)),
	);
	if (files.size === 0) return plan;
	const byName = new Map(
		workspaces.map((workspace) => [workspace.name, workspace.dir]),
	);
	const builds = new Set(plan.build);
	for (const name of imports(files)) {
		const dir = byName.get(name);
		if (dir === undefined)
			throw new Error(`script test requires unknown workspace ${name}`);
		builds.add(dir);
	}
	return { ...plan, build: [...builds].sort() };
}

export function selectTests(changes: readonly Change[]): SelectionPlan {
	const affected = sovraAffected();
	if (affected === undefined)
		return { mode: "all", reason: "the sovra import graph is unavailable" };
	const { tests, binaries } = selectionRoots();
	const workspaces = selectionWorkspaces();
	const plan = planTestSelection({
		changes,
		workspaces,
		testFiles: tests,
		runnerOf: (file) =>
			existsSync(file) && isNodeTestFile(file) ? "node-test" : "vitest",
		exists: existsSync,
		affected: withBinaryReaders(affected, binaries, (path) =>
			readFileSync(path, "utf8"),
		),
		mentioning: mentioning(tests),
		nestedPackages: nestedPackages(
			entries(git(["ls-files", "-z", "--", "package.json", "**/package.json"])),
			workspaces,
		),
	});
	return withScriptTestBuilds(plan, workspaces, (files) =>
		packagesScriptsTestsImport(undefined, files),
	);
}

type Step = Readonly<{
	label: string;
	command: string;
	args: string[];
	cwd?: string;
}>;

function pnpm(pnpmArgs: string[], cwd?: string): Step {
	const invocation = commandForPlatform("pnpm", pnpmArgs);
	const step: Step = {
		label: ["pnpm", ...pnpmArgs].join(" "),
		command: invocation.command,
		args: invocation.args,
	};
	if (cwd === undefined) return step;
	return { ...step, cwd };
}

export function unitSteps(
	unit: SelectionUnit,
	workspaces: readonly SelectionWorkspace[],
): Step[] {
	if (unit.runner === "node-test") {
		const args = [
			"--import",
			"./scripts/lib/ts-loader.mts",
			"--test",
			...unit.files,
		];
		return [
			{
				label: ["node", ...args].join(" "),
				command: process.execPath,
				args,
			},
		];
	}
	if (unit.workspace === ".")
		return [
			pnpm([
				"exec",
				"vitest",
				"run",
				"--config",
				"vitest.config.ts",
				"--passWithNoTests",
				...unit.files,
			]),
		];
	if (unit.whole)
		return [
			pnpm([
				"exec",
				"turbo",
				"run",
				"test",
				`--filter=./${unit.workspace}`,
				"--output-logs=new-only",
			]),
		];
	const workspace = workspaces.find(
		(candidate) => candidate.dir === unit.workspace,
	);
	const setup = workspace?.runPretest
		? [pnpm(["--dir", unit.workspace, "run", "pretest"])]
		: [];
	const command = parseVitestScript(workspace?.testScript);
	if (command === undefined) return [];
	if (unit.config !== undefined)
		return [
			...setup,
			pnpm([
				"--dir",
				unit.workspace,
				"exec",
				"vitest",
				"run",
				"--config",
				unit.config,
				...unit.files,
			]),
		];
	return [
		...setup,
		...command.prelude.map((segment) =>
			pnpm(["--dir", unit.workspace, "exec", "sh", "-c", segment]),
		),
		pnpm([
			"--dir",
			unit.workspace,
			"exec",
			"vitest",
			"run",
			...(command.flags.some(
				(flag) =>
					flag === "--passWithNoTests" || flag.startsWith("--passWithNoTests="),
			)
				? []
				: ["--passWithNoTests"]),
			...command.flags,
			...unit.files,
		]),
	];
}

export function watchSteps(
	unit: SelectionUnit,
	workspaces: readonly SelectionWorkspace[],
): Step[] | undefined {
	if (unit.runner !== "vitest") return undefined;
	if (unit.workspace === ".")
		return [
			pnpm([
				"exec",
				"vitest",
				"watch",
				"--config",
				"vitest.config.ts",
				"--passWithNoTests",
				...unit.files,
			]),
		];
	const workspace = workspaces.find(
		(candidate) => candidate.dir === unit.workspace,
	);
	if (unit.config !== undefined)
		return [
			...(workspace?.runPretest
				? [pnpm(["--dir", unit.workspace, "run", "pretest"])]
				: []),
			pnpm([
				"--dir",
				unit.workspace,
				"exec",
				"vitest",
				"watch",
				"--config",
				unit.config,
			]),
		];
	const command = parseVitestScript(workspace?.testScript);
	if (command === undefined) return undefined;
	return [
		...(workspace?.lifecycle === undefined && !workspace?.runPretest
			? []
			: [pnpm(["--dir", unit.workspace, "run", "--if-present", "pretest"])]),
		...command.prelude.map((segment) =>
			pnpm(["--dir", unit.workspace, "exec", "sh", "-c", segment]),
		),
		pnpm([
			"--dir",
			unit.workspace,
			"exec",
			"vitest",
			"watch",
			...(command.flags.some(
				(flag) =>
					flag === "--passWithNoTests" || flag.startsWith("--passWithNoTests="),
			)
				? []
				: ["--passWithNoTests"]),
			...command.flags,
			...command.filters,
		]),
	];
}

export function broadScope(
	changes: readonly Change[],
	workspaces: readonly SelectionWorkspace[],
	env: NodeJS.ProcessEnv = process.env,
): string[] {
	if (env.HOBO_ALLOW_BROAD_TESTS === "1" || env.CI === "true" || env.CI === "1")
		return ["--affected"];
	const dirs = new Set<string>();
	for (const change of changes) {
		const dir = workspaceOf(change.path, workspaces)?.dir;
		if (dir !== undefined && dir !== ".") dirs.add(dir);
	}
	return [...dirs].sort().map((dir) => `--filter=./${dir}`);
}

export function testStepEnvironment(
	env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
	return gitEnvironment(sanitizeNodeOptions(env));
}

function runStep(step: Step): Promise<number> {
	console.log(
		`\n▶ ${step.cwd === undefined ? "" : `(${step.cwd}) `}${step.label}`,
	);
	const child = spawn(step.command, step.args, {
		stdio: "inherit",
		cwd: step.cwd,
		env: testStepEnvironment(),
	});
	return new Promise((done) => {
		child.once("error", (error) => {
			console.error(`fail  ${step.label} — ${error.message}`);
			done(1);
		});
		child.once("exit", (code) => done(code ?? 1));
	});
}

async function runSequence(steps: readonly Step[]): Promise<number> {
	for (const step of steps) {
		const status = await runStep(step);
		if (status !== 0) return status;
	}
	return 0;
}

async function runBounded(
	jobs: readonly (readonly Step[])[],
	limit: number,
): Promise<number> {
	let next = 0;
	let failed = 0;
	const worker = async () => {
		while (next < jobs.length) {
			const job = jobs[next];
			next += 1;
			const status = await runSequence(job ?? []);
			if (status !== 0) failed = status;
		}
	};
	await Promise.all(
		Array.from({ length: Math.min(limit, jobs.length) }, worker),
	);
	return failed;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	const changes = collectChanges();
	const plan = selectTests(changes);
	if (json) {
		console.log(JSON.stringify(plan));
		process.exit(0);
	}
	console.log(describeSelection(plan));
	if (explain || plan.mode === "none") process.exit(0);
	if (watch && plan.mode === "all") {
		console.error(
			`fail  test:watch — ${plan.reason}; watch mode needs a selection, so run pnpm run test:changed first`,
		);
		process.exit(2);
	}
	if (plan.mode === "all") {
		const scope = broadScope(changes, selectionWorkspaces());
		if (scope.length === 0) {
			console.log(
				"skip  test selection — every workspace is affected; set HOBO_ALLOW_BROAD_TESTS=1 to run them all",
			);
			process.exit(0);
		}
		process.exit(
			await runSequence([
				pnpm([
					"exec",
					"turbo",
					"run",
					"test",
					...scope,
					"--continue",
					"--output-logs=new-only",
					...(process.env.HOBO_TURBO_CONCURRENCY
						? [`--concurrency=${process.env.HOBO_TURBO_CONCURRENCY}`]
						: []),
				]),
			]),
		);
	}
	const workspaces = selectionWorkspaces();
	if (plan.build.length > 0) {
		const built = await runSequence([
			pnpm([
				"exec",
				"turbo",
				"run",
				"build",
				...plan.build.map((dir) => `--filter=./${dir}`),
				"--output-logs=errors-only",
			]),
		]);
		if (built !== 0) process.exit(built);
	}
	if (watch) {
		const watchers = plan.units.flatMap((unit) => {
			const steps = watchSteps(unit, workspaces);
			if (steps === undefined)
				console.log(
					`skip  ${unit.workspace} [${unit.runner}] has no vitest watch mode; run pnpm run test:changed for it`,
				);
			return steps === undefined ? [] : [steps];
		});
		if (plan.build.length > 0)
			watchers.push([
				pnpm([
					"exec",
					"turbo",
					"watch",
					"build",
					...plan.build.map((dir) => `--filter=./${dir}`),
					"--output-logs=errors-only",
				]),
			]);
		process.exit(await runBounded(watchers, watchers.length));
	}
	const limit = Math.max(
		1,
		Number.parseInt(process.env.HOBO_TEST_SELECTION_CONCURRENCY ?? "", 10) ||
			Math.max(1, Math.floor(availableParallelism() / 2)),
	);
	const status = await runBounded(
		plan.units.map((unit) => unitSteps(unit, workspaces)),
		limit,
	);
	console.log(
		status === 0
			? "\nok  test selection — every selected test passed"
			: `\nfail  test selection — exit ${status}`,
	);
	process.exit(status);
}
