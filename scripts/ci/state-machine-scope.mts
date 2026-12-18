import { readdirSync, statSync, writeFileSync } from "node:fs";
import { posix } from "node:path";
import process from "node:process";
import { readStdin } from "../lib/read-stdin.mts";
import { affectedLanes } from "./affected-lanes.mts";
import {
	CI_INPUTS,
	CODE,
	candidates,
	diskTree,
	literalSpecifiers,
	packageName,
	type Tree,
	type Workspace,
	workspaceDistSource,
} from "./job-scope.mts";

export type StateMachineScope = Readonly<{ needed: boolean; reason: string }>;

export type StateMachineSelection = StateMachineScope &
	Readonly<{ skills: "all" | readonly string[] }>;

export type SkillTree = Tree &
	Readonly<{
		list: (dir: string) => readonly string[];
		isDir: (path: string) => boolean;
	}>;

export const SKILLS_DIR = ".agents/skills";
export const SKILL_PREFIX = /^\.agents\/skills\/verify-[^/]+\//;

export const BUILT_PACKAGES: readonly string[] = [
	"@hobo/economics-dispatcher",
	"@hobo/ci-core",
	"@hobo/cd-core",
	"@hobo/identity-core",
	"@hobo/data-eventstore-sqlite",
	"@hobo/runtime-core",
];

export const DRIVERS: readonly string[] = [
	"scripts/checks/all-state-machines.sh",
	"scripts/checks/formal-skill-seconds.tsv",
	"scripts/checks/state-machine.sh",
	"scripts/lib/ensure-formal-build.mts",
	"scripts/ci/lanes/state-machine-verification.sh",
	"scripts/ci/prefetch-formal-verification-tools.mts",
	"scripts/ci/state-machine-scope.mts",
	"scripts/ci/deps-layer.mts",
	"scripts/ci/pnpm-install.mts",
	"scripts/dev/ensure-ts-autocode-links.mts",
	"scripts/lib/model-check.mts",
];

export const WORKFLOW_INPUTS: readonly RegExp[] = [
	/^\.github\/workflows\/hobo-ci\.yml$/,
	/^\.github\/workflows\/actions\.lock$/,
	/^\.github\/actions\//,
	/^\.github\/action-pins\.env$/,
	...CI_INPUTS.filter(
		(pattern) => !pattern.test(".github/workflows/unrelated.yml"),
	),
];

export const ROOT_INPUTS: readonly RegExp[] = [
	/^package\.json$/,
	/^pnpm-lock\.yaml$/,
	/^pnpm-workspace\.yaml$/,
	/^turbo\.json$/,
	/^mise\.toml$/,
	/^mise\.lock$/,
	/^\.npmrc$/,
	/^\.node-version$/,
	/^tsconfig[^/]*\.json$/,
];

const MENTIONED_PATH =
	/(?:^|[^\w.@-])((?:apps|packages|scripts|src|tools|external|examples|vendor)\/[\w.@/{},*-]*)/g;
const FILE_GLOB = /^(?:[\w.@-]+\/)+[\w.@-]+\*[-\w.@]+$/u;
const MENTIONED_ROOT_FILE = /["'`]([\w-][\w.-]*\.[\w]+)["'`]/g;
const SHELL = /\.(?:sh|bash)$/;
const MENTIONED_PACKAGE = /@[a-z0-9][\w.-]*\/[a-z0-9][\w.-]*/g;

export type Reached = Readonly<{
	files: ReadonlySet<string>;
	dirs: ReadonlySet<string>;
	globs: ReadonlySet<string>;
	packages: ReadonlySet<string>;
}>;

export function skillNames(tree: SkillTree): readonly string[] {
	return [
		...new Set(
			tree
				.list(SKILLS_DIR)
				.filter((path) => SKILL_PREFIX.test(path))
				.map((path) => path.split("/")[2] ?? ""),
		),
	].sort();
}

export function stateMachineReach(
	tree: SkillTree,
	skill?: string,
): Reached | { unscoped: string } {
	const byName = new Map(tree.workspaces.map((ws) => [ws.name, ws]));
	const byDepth = [...tree.workspaces].sort(
		(a, b) => b.dir.length - a.dir.length,
	);
	const ownerOf = (path: string) =>
		byDepth.find((ws) => path === ws.dir || path.startsWith(`${ws.dir}/`));
	const files = new Set<string>();
	const dirs = new Set<string>();
	const globs = new Set<string>();
	const packages = new Set<string>();
	const addPackage = (ws: Workspace) => {
		if (packages.has(ws.dir)) return;
		packages.add(ws.dir);
		for (const dependency of ws.dependencies) {
			const next = byName.get(dependency);
			if (next) addPackage(next);
		}
	};
	for (const name of skill === undefined ? BUILT_PACKAGES : []) {
		const ws = byName.get(name);
		if (!ws)
			return { unscoped: `built package ${name} is not in the workspace` };
		addPackage(ws);
	}
	const skillFiles = tree
		.list(skill === undefined ? SKILLS_DIR : `${SKILLS_DIR}/${skill}`)
		.filter((path) => SKILL_PREFIX.test(path));
	if (skillFiles.length === 0)
		return { unscoped: `no verification skill under ${SKILLS_DIR}` };
	const queue = [...(skill === undefined ? DRIVERS : []), ...skillFiles];
	const seen = new Set<string>();
	const unresolved: string[] = [];
	for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
		if (seen.has(file)) continue;
		seen.add(file);
		const owner = ownerOf(file);
		if (owner) {
			addPackage(owner);
			continue;
		}
		files.add(file);
		const source = tree.read(file);
		if (source === undefined) return { unscoped: `cannot read ${file}` };
		if (CODE.test(file))
			for (const specifier of literalSpecifiers(
				withoutLeadingComments(source),
			)) {
				if (!specifier.startsWith(".")) {
					const ws = byName.get(packageName(specifier));
					if (ws) addPackage(ws);
					continue;
				}
				const base = posix
					.normalize(posix.join(posix.dirname(file), specifier))
					.replace(/\/+$/u, "");
				if (base.startsWith("../"))
					return { unscoped: `${file} imports outside the repository` };
				const generatedBy = ownerOf(base);
				if (generatedBy && base.startsWith(`${generatedBy.dir}/dist/`)) {
					if (!workspaceDistSource(base, generatedBy, tree))
						return { unscoped: `cannot resolve ${specifier} from ${file}` };
					addPackage(generatedBy);
					continue;
				}
				const target = candidates(base).find((path) => tree.isFile(path));
				if (target) queue.push(target);
				else if (base !== "." && tree.isDir(base)) dirs.add(base);
				else if (base !== ".")
					return { unscoped: `cannot resolve ${specifier} from ${file}` };
			}
		for (const match of source.matchAll(MENTIONED_PACKAGE)) {
			const ws = byName.get(match[0]);
			if (ws) addPackage(ws);
		}
		if (!SKILL_PREFIX.test(file) && !SHELL.test(file)) continue;
		for (const match of source.matchAll(MENTIONED_PATH)) {
			const reference = match[1] ?? "";
			if (FILE_GLOB.test(reference)) {
				if (!globs.has(reference)) {
					globs.add(reference);
					queue.push(
						...tree
							.list(posix.dirname(reference))
							.filter((path) => posix.matchesGlob(path, reference)),
					);
				}
				continue;
			}
			const mention = reference.split(/[{},*]/u)[0]?.replace(/[/.]+$/u, "");
			if (!mention || mention.split("/").includes("..")) continue;
			const ws = ownerOf(mention);
			if (ws) {
				addPackage(ws);
				continue;
			}
			if (tree.isFile(mention)) queue.push(mention);
			else if (tree.isDir(mention)) dirs.add(mention);
			else unresolved.push(mention);
		}
		for (const match of source.matchAll(MENTIONED_ROOT_FILE)) {
			const name = match[1] ?? "";
			if (tree.isFile(name)) files.add(name);
		}
	}
	for (const mention of unresolved) {
		const inPackage = [...packages].some((dir) =>
			existingAncestor(`${dir}/${mention}`, tree).startsWith(`${dir}/`),
		);
		if (!inPackage) dirs.add(existingAncestor(mention, tree));
	}
	return { files, dirs, globs, packages };
}

function withoutLeadingComments(source: string): string {
	return source
		.replace(/^[ \t]*\/\*[\s\S]*?\*\/[ \t]*$/gmu, "")
		.replace(/^[ \t]*\/\/.*$/gmu, "");
}

function existingAncestor(path: string, tree: SkillTree): string {
	const segments = path.split("/");
	for (let length = segments.length; length > 1; length -= 1) {
		const ancestor = segments.slice(0, length).join("/");
		if (tree.isDir(ancestor)) return ancestor;
	}
	return segments[0] ?? path;
}

export function stateMachineScope(
	changedPaths: readonly string[],
	tree: SkillTree,
): StateMachineScope {
	const changed = changedPaths
		.map((path) => path.trim())
		.filter((path) => path !== "");
	if (changed.length === 0)
		return { needed: true, reason: "empty diff (base unresolved?)" };
	const skill = changed.find((path) => SKILL_PREFIX.test(path));
	if (skill)
		return { needed: true, reason: `verification skill changed: ${skill}` };
	const input = changed.find((path) =>
		[...WORKFLOW_INPUTS, ...ROOT_INPUTS].some((pattern) => pattern.test(path)),
	);
	if (input)
		return {
			needed: true,
			reason: `workflow, pin or root input changed: ${input}`,
		};
	const outside = changed.filter(
		(path) => !tree.workspaces.some((ws) => path.startsWith(`${ws.dir}/`)),
	);
	const lanes = affectedLanes(outside, tree.isFile);
	if (outside.length > 0 && lanes.mode === "all")
		return { needed: true, reason: lanes.reason };
	const reached = stateMachineReach(tree);
	if ("unscoped" in reached) return { needed: true, reason: reached.unscoped };
	const hit = changed.find((path) => reaches(reached, path));
	if (hit)
		return {
			needed: true,
			reason: `${hit} is exercised by the verification skills`,
		};
	return {
		needed: false,
		reason: `no changed path reaches the verification skills (${reached.packages.size} package(s), ${reached.files.size} file(s), ${reached.dirs.size} directory(ies), ${reached.globs.size} file glob(s))`,
	};
}

function reaches(reached: Reached, path: string): boolean {
	const within = (dirs: ReadonlySet<string>) =>
		[...dirs].some((dir) => path.startsWith(`${dir}/`));
	return (
		reached.files.has(path) ||
		within(reached.dirs) ||
		within(reached.packages) ||
		[...reached.globs].some((glob) => posix.matchesGlob(path, glob))
	);
}

export function stateMachineSelection(
	changedPaths: readonly string[],
	tree: SkillTree,
): StateMachineSelection {
	const scope = stateMachineScope(changedPaths, tree);
	if (!scope.needed) return { ...scope, skills: [] };
	const all = (reason: string) => ({
		needed: true,
		reason,
		skills: "all" as const,
	});
	const changed = changedPaths
		.map((path) => path.trim())
		.filter((path) => path !== "");
	if (changed.length === 0) return all(scope.reason);
	const shared = changed.find(
		(path) =>
			DRIVERS.includes(path) ||
			[...WORKFLOW_INPUTS, ...ROOT_INPUTS].some((pattern) =>
				pattern.test(path),
			),
	);
	if (shared) return all(`shared input changed: ${shared}`);
	const outside = changed.filter(
		(path) => !tree.workspaces.some((ws) => path.startsWith(`${ws.dir}/`)),
	);
	const lanes = affectedLanes(outside, tree.isFile);
	if (outside.length > 0 && lanes.mode === "all") return all(lanes.reason);
	const everything = stateMachineReach(tree);
	if ("unscoped" in everything) return all(everything.unscoped);
	const skills = skillNames(tree);
	const perSkill = new Map<string, Reached>();
	for (const skill of skills) {
		const reached = stateMachineReach(tree, skill);
		if ("unscoped" in reached) return all(`${skill}: ${reached.unscoped}`);
		perSkill.set(skill, reached);
	}
	const selected = new Set<string>();
	for (const path of changed) {
		if (!SKILL_PREFIX.test(path) && !reaches(everything, path)) continue;
		const covering = skills.filter(
			(skill) =>
				path.startsWith(`${SKILLS_DIR}/${skill}/`) ||
				reaches(perSkill.get(skill) as Reached, path),
		);
		if (covering.length === 0)
			return all(`no single verification skill accounts for ${path}`);
		for (const skill of covering) selected.add(skill);
	}
	if (selected.size === 0) return all(scope.reason);
	return {
		needed: true,
		reason: `${selected.size} of ${skills.length} verification skills reach the change`,
		skills: [...selected].sort(),
	};
}

function listFiles(dir: string): string[] {
	try {
		return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
			const path = posix.join(dir, entry.name);
			if (entry.isDirectory()) return listFiles(path);
			return entry.isFile() ? [path] : [];
		});
	} catch {
		return [];
	}
}

export function diskSkillTree(): SkillTree {
	return {
		...diskTree(),
		list: listFiles,
		isDir: (path) => {
			try {
				return statSync(path).isDirectory();
			} catch {
				return false;
			}
		},
	};
}

if (import.meta.url === `file://${process.argv[1]}`) {
	const scope = stateMachineSelection(readStdin().split("\n"), diskSkillTree());
	console.error(
		`state-machine-scope: ${scope.needed ? "verify" : "skip"} (${scope.reason})`,
	);
	const skillsOut = process.argv
		.find((arg) => arg.startsWith("--skills-out="))
		?.slice("--skills-out=".length);
	if (skillsOut)
		writeFileSync(
			skillsOut,
			`${scope.skills === "all" ? "all" : scope.skills.join(" ")}\n`,
		);
	process.stdout.write(`${scope.needed}\n`);
}
