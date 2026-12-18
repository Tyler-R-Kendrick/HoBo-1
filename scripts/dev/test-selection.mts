import { matchesGlob, posix } from "node:path";

export type ChangeKind = "added" | "modified" | "deleted";

export type Change = Readonly<{ path: string; kind: ChangeKind }>;

export type SelectionWorkspace = Readonly<{
	dir: string;
	name: string;
	testScript: string | undefined;
	hasDist: boolean;
	ownConfigs?: ReadonlyMap<string, readonly string[]>;
	lifecycle?: string;
	runPretest?: boolean;
	configInputs?: readonly string[];
	ownedConfigInputs?: ReadonlyMap<string, readonly string[]> | undefined;
}>;

export type TestRunner = "vitest" | "node-test";

export type SelectionUnit = Readonly<{
	workspace: string;
	runner: TestRunner;
	files: readonly string[];
	whole: boolean;
	reasons: readonly string[];
	config?: string;
}>;

export type SelectionPlan =
	| Readonly<{ mode: "none"; reason: string }>
	| Readonly<{ mode: "all"; reason: string }>
	| Readonly<{
			mode: "selected";
			units: readonly SelectionUnit[];
			build: readonly string[];
			skipped: readonly string[];
	  }>;

export type AffectedResult = Readonly<{
	files: readonly string[];
	opaque: readonly string[];
}>;

export type AffectedTests = (
	testFiles: readonly string[],
	changes: readonly string[],
) => AffectedResult;

export type SelectionInput = Readonly<{
	changes: readonly Change[];
	workspaces: readonly SelectionWorkspace[];
	testFiles: readonly string[];
	runnerOf: (testFile: string) => TestRunner;
	exists: (path: string) => boolean;
	affected: AffectedTests;
	mentioning: (path: string) => readonly string[];
	nestedPackages?: readonly string[];
}>;

const CODE = /\.(?:[cm]?[jt]s|[jt]sx)$/u;
const TEST_FILE = /\.(?:test|spec)\.(?:[cm]?[jt]s|[jt]sx)$/u;
const DOCS = /\.(?:md|mdx|txt)$/u;
const ROOT_INPUTS = [
	/^package\.json$/u,
	/^pnpm-lock\.yaml$/u,
	/^pnpm-workspace\.yaml$/u,
	/^turbo\.json$/u,
	/^tsconfig(?:\.[\w-]+)?\.json$/u,
	/^vitest(?:\.[\w-]+)?\.config\.[cm]?[jt]s$/u,
	/^test\/setup\//u,
	/^scripts\/ci\/vitest-max-workers\.mts$/u,
	/^mise\.toml$/u,
	/^\.npmrc$/u,
];
const WORKSPACE_INPUTS = [
	/^package\.json$/u,
	/^tsconfig(?:\.[\w-]+)?\.json$/u,
	/^vitest(?:\.[\w-]+)?\.config\.[cm]?[jt]s$/u,
	/^(?:test|tests)\/setup\//u,
	/^(?:test|tests)\/(?:[\w-]+\/)*(?:setup|global-setup|subprocess-teardown)\.[cm]?[jt]s$/u,
];
const SHELL_OPERATOR = /[;|`$<>]|\|\||(?<!&)&(?!&)/u;

export function workspaceOf(
	path: string,
	workspaces: readonly SelectionWorkspace[],
): SelectionWorkspace | undefined {
	let best: SelectionWorkspace | undefined;
	for (const workspace of workspaces) {
		if (workspace.dir === ".") continue;
		if (!path.startsWith(`${workspace.dir}/`)) continue;
		if (best === undefined || workspace.dir.length > best.dir.length)
			best = workspace;
	}
	return best ?? workspaces.find((workspace) => workspace.dir === ".");
}

function inNestedPackage(
	path: string,
	workspaces: readonly SelectionWorkspace[],
	nestedPackages: readonly string[],
): boolean {
	const owner = workspaceOf(path, workspaces)?.dir ?? ".";
	return nestedPackages.some(
		(dir) =>
			path.startsWith(`${dir}/`) &&
			(owner === "." || dir.startsWith(`${owner}/`)),
	);
}

export function distCounterpart(
	path: string,
	workspace: SelectionWorkspace,
): string | undefined {
	if (workspace.dir === ".") return undefined;
	const relative = path.slice(workspace.dir.length + 1);
	const match = /^src\/(.+)\.(m?)tsx?$/u.exec(relative);
	if (match === null) return undefined;
	return `${workspace.dir}/dist/${match[1]}.${match[2]}js`;
}

export type VitestCommand = Readonly<{
	prelude: readonly string[];
	filters: readonly string[];
	flags: readonly string[];
	excludes: readonly string[];
}>;

export function parseVitestScript(
	script: string | undefined,
): VitestCommand | undefined {
	if (script === undefined || SHELL_OPERATOR.test(script)) return undefined;
	const segments = script.split("&&").map((segment) => segment.trim());
	const vitest = segments.filter((segment) => /^vitest run\b/u.test(segment));
	if (vitest.length !== 1 || segments.at(-1) !== vitest[0]) return undefined;
	const tokens = tokenize(vitest[0]?.slice("vitest run".length) ?? "");
	if (tokens === undefined) return undefined;
	const filters: string[] = [];
	const flags: string[] = [];
	const excludes: string[] = [];
	for (let index = 0; index < tokens.length; index += 1) {
		const token = tokens[index] ?? "";
		if (!token.startsWith("-")) {
			filters.push(token);
			continue;
		}
		const [name, inline] = token.split(/=(.*)/su, 2);
		const takesValue = [
			"--config",
			"--exclude",
			"--project",
			"--pool",
		].includes(name ?? "");
		const separate = takesValue && inline === undefined;
		if (separate) index += 1;
		const value = takesValue ? (inline ?? tokens[index]) : undefined;
		if (takesValue && value === undefined) return undefined;
		if (name === "--exclude" && value !== undefined) excludes.push(value);
		flags.push(...(value === undefined ? [token] : [name ?? "", value]));
	}
	return {
		prelude: segments
			.slice(0, -1)
			.filter((segment) => !/^pnpm (?:run )?build$/u.test(segment)),
		filters,
		flags,
		excludes,
	};
}

function tokenize(text: string): string[] | undefined {
	const tokens: string[] = [];
	const pattern = /'([^']*)'|"([^"]*)"|(\S+)/gu;
	for (const match of text.matchAll(pattern)) {
		const token = match[1] ?? match[2] ?? match[3] ?? "";
		if (/['"\\]/u.test(match[3] ?? "")) return undefined;
		tokens.push(token);
	}
	return tokens;
}

export function inDefaultRun(
	relative: string,
	command: VitestCommand,
): boolean {
	if (
		command.filters.length > 0 &&
		!command.filters.some((filter) => relative.includes(filter))
	)
		return false;
	return !command.excludes.some((pattern) => matchesGlob(relative, pattern));
}

function isWorkspaceInput(
	relative: string,
	workspace: SelectionWorkspace,
): boolean {
	if (WORKSPACE_INPUTS.some((pattern) => pattern.test(relative))) return true;
	if (workspace.configInputs?.includes(relative)) return true;
	if (DOCS.test(relative)) return false;
	return !CODE.test(relative);
}

export function planTestSelection(input: SelectionInput): SelectionPlan {
	const { changes, workspaces } = input;
	if (changes.length === 0) return { mode: "none", reason: "no changed files" };
	const rootInput = changes.find((change) =>
		ROOT_INPUTS.some((pattern) => pattern.test(change.path)),
	);
	if (rootInput !== undefined)
		return {
			mode: "all",
			reason: `${rootInput.path} is an input of every workspace`,
		};

	const whole = new Map<string, string[]>();
	const graphChanges = new Set<string>();
	const mentioned = new Set<string>();
	const touchedConfigs = new Map<string, Set<string>>();
	const built = new Set<string>();
	const note = (dir: string, reason: string) => {
		const reasons = whole.get(dir) ?? [];
		reasons.push(reason);
		whole.set(dir, reasons);
	};

	for (const change of changes) {
		const workspace = workspaceOf(change.path, workspaces);
		if (workspace === undefined) continue;
		const relative =
			workspace.dir === "."
				? change.path
				: change.path.slice(workspace.dir.length + 1);
		if (
			DOCS.test(relative) ||
			(workspace.dir === "." && !CODE.test(relative))
		) {
			for (const test of input.mentioning(change.path)) mentioned.add(test);
			continue;
		}
		if (workspace.dir !== ".") built.add(workspace.dir);
		if (change.kind === "deleted") {
			if (workspace.dir === ".") {
				for (const test of input.mentioning(change.path)) mentioned.add(test);
				continue;
			}
			note(workspace.dir, `${change.path} was deleted`);
			const dist = distCounterpart(change.path, workspace);
			if (dist !== undefined && input.exists(dist)) graphChanges.add(dist);
			else if (workspace.dir !== ".") graphChanges.add(`npm:${workspace.name}`);
			continue;
		}
		const ownedConfig = workspace.ownedConfigInputs?.get(relative);
		if (ownedConfig !== undefined) {
			const configs = touchedConfigs.get(workspace.dir) ?? new Set<string>();
			for (const config of ownedConfig) configs.add(config);
			touchedConfigs.set(workspace.dir, configs);
			graphChanges.add(change.path);
			continue;
		}
		if (isWorkspaceInput(relative, workspace)) {
			note(workspace.dir, `${change.path} is a workspace input`);
			if (workspace.dir !== ".") graphChanges.add(`npm:${workspace.name}`);
			continue;
		}
		graphChanges.add(change.path);
		const dist = distCounterpart(change.path, workspace);
		if (dist !== undefined && input.exists(dist)) graphChanges.add(dist);
		else if (dist !== undefined && !workspace.hasDist)
			graphChanges.add(`npm:${workspace.name}`);
	}

	const graph =
		graphChanges.size === 0
			? { files: [], opaque: [] }
			: input.affected(input.testFiles, [...graphChanges]);
	const hit = new Set(graph.files);
	for (const test of mentioned) hit.add(test);
	const changedWorkspaces = new Set(
		changes.map((change) => workspaceOf(change.path, workspaces)?.dir),
	);
	for (const test of graph.opaque)
		if (
			TEST_FILE.test(test) &&
			changedWorkspaces.has(workspaceOf(test, workspaces)?.dir)
		)
			hit.add(test);
	for (const change of changes)
		if (change.kind !== "deleted" && TEST_FILE.test(change.path))
			hit.add(change.path);

	const byWorkspace = new Map<string, Set<string>>();
	const skipped: string[] = [];
	for (const file of hit) {
		if (inNestedPackage(file, workspaces, input.nestedPackages ?? [])) {
			skipped.push(file);
			continue;
		}
		const workspace = workspaceOf(file, workspaces);
		if (workspace === undefined) continue;
		const files = byWorkspace.get(workspace.dir) ?? new Set<string>();
		files.add(file);
		byWorkspace.set(workspace.dir, files);
	}

	const units: SelectionUnit[] = [];
	for (const workspace of workspaces) {
		const reasons = whole.get(workspace.dir);
		const files = byWorkspace.get(workspace.dir);
		const configs = touchedConfigs.get(workspace.dir);
		if (reasons === undefined && files === undefined && configs === undefined)
			continue;
		if (workspace.dir === ".") {
			units.push(...rootUnits([...(files ?? [])], input.runnerOf));
			continue;
		}
		const command = parseVitestScript(workspace.testScript);
		const relative = [...(files ?? [])]
			.map((file) => file.slice(workspace.dir.length + 1))
			.filter((file) => command === undefined || inDefaultRun(file, command))
			.sort();
		if (
			reasons !== undefined ||
			command === undefined ||
			workspace.lifecycle !== undefined
		) {
			units.push({
				workspace: workspace.dir,
				runner: "vitest",
				files: [],
				whole: true,
				reasons: reasons ?? [
					command === undefined
						? `its test script is not a plain vitest run, so it runs whole for ${relative.length} hit(s)`
						: `${workspace.lifecycle}, so it runs whole for ${relative.length} hit(s)`,
				],
			});
			continue;
		}
		const claimed = new Set<string>();
		const owned: SelectionUnit[] = [];
		for (const [config, list] of workspace.ownConfigs ?? new Map()) {
			const configChanged = configs?.has(config) === true;
			const files = configChanged
				? [...list]
				: relative.filter((file) => list.includes(file));
			for (const file of files) claimed.add(file);
			if (files.length > 0)
				owned.push({
					workspace: workspace.dir,
					runner: "vitest",
					files,
					whole: false,
					reasons: [
						configChanged
							? `${config} or its inputs changed`
							: `${files.length} test file(s) under ${config} import the change`,
					],
					config,
				});
		}
		const rest = relative.filter((file) => !claimed.has(file));
		if (rest.length > 0)
			units.push({
				workspace: workspace.dir,
				runner: "vitest",
				files: rest,
				whole: false,
				reasons: [`${rest.length} test file(s) import the change`],
			});
		units.push(...owned);
	}

	if (units.length === 0)
		return {
			mode: "none",
			reason:
				skipped.length === 0
					? "no test imports the changed files"
					: `only tests of nested non-workspace packages import the changed files: ${skipped.sort().join(", ")}`,
		};
	for (const unit of units)
		if (unit.workspace !== ".") built.add(unit.workspace);
	return {
		mode: "selected",
		units,
		build: [...built].sort(),
		skipped: skipped.sort(),
	};
}

function rootUnits(
	files: readonly string[],
	runnerOf: (file: string) => TestRunner,
): SelectionUnit[] {
	const sorted = [...files].sort();
	const nodeTest = sorted.filter((file) => runnerOf(file) === "node-test");
	const vitest = sorted.filter((file) => runnerOf(file) === "vitest");
	const units: SelectionUnit[] = [];
	if (nodeTest.length > 0)
		units.push({
			workspace: ".",
			runner: "node-test",
			files: nodeTest,
			whole: false,
			reasons: [`${nodeTest.length} root node:test file(s) import the change`],
		});
	if (vitest.length > 0)
		units.push({
			workspace: ".",
			runner: "vitest",
			files: vitest,
			whole: false,
			reasons: [`${vitest.length} root vitest file(s) import the change`],
		});
	return units;
}

export function describeSelection(plan: SelectionPlan): string {
	if (plan.mode !== "selected")
		return `test selection: ${plan.mode} (${plan.reason})`;
	const lines = [
		`test selection: ${plan.units.length} unit(s), ${plan.units.reduce((sum, unit) => sum + unit.files.length, 0)} selected file(s), ${plan.units.filter((unit) => unit.whole).length} whole suite(s)`,
	];
	for (const unit of plan.units)
		lines.push(
			`  ${unit.whole ? "whole " : "subset"} ${posix.join(unit.workspace)} [${unit.runner}] ${unit.reasons.join("; ")}`,
		);
	for (const file of plan.skipped)
		lines.push(
			`  skip   ${file} belongs to a nested package that is not a workspace member`,
		);
	return lines.join("\n");
}
