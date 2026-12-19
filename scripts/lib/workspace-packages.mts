import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, posix } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));

export type WorkspaceLookup = {
	readonly root?: string;
	readonly globs?: readonly string[];
	readonly exists?: (path: string) => boolean;
};

export function parseWorkspaceGlobs(yaml: string): string[] {
	const globs: string[] = [];
	let inPackages = false;
	for (const line of yaml.split(/\r?\n/u)) {
		if (/^packages:\s*$/u.test(line)) {
			inPackages = true;
			continue;
		}
		if (!inPackages) continue;
		const entry = /^\s+-\s*["']?([^"'\s#]+)["']?\s*(?:#.*)?$/u.exec(line);
		if (entry?.[1]) {
			if (!entry[1].startsWith("!")) globs.push(entry[1].replace(/\/+$/u, ""));
			continue;
		}
		if (/^\S/u.test(line)) break;
	}
	return globs;
}

export function readWorkspaceGlobs(root: string = REPO_ROOT): string[] {
	const path = join(root, "pnpm-workspace.yaml");
	if (!existsSync(path)) return [];
	return parseWorkspaceGlobs(readFileSync(path, "utf8"));
}

function segmentsOf(path: string): string[] {
	return path
		.replaceAll("\\", "/")
		.split("/")
		.filter((segment) => segment !== "" && segment !== ".");
}

const SEGMENT_REGEX_CACHE = new Map<string, RegExp>();
const GLOB_PATTERN_CACHE = new Map<string, readonly string[]>();

function patternOf(glob: string): readonly string[] {
	let cached = GLOB_PATTERN_CACHE.get(glob);
	if (cached === undefined) {
		cached = segmentsOf(glob);
		GLOB_PATTERN_CACHE.set(glob, cached);
	}
	return cached;
}

function segmentMatches(pattern: string, segment: string): boolean {
	if (pattern === "*") return !segment.startsWith(".");
	if (!pattern.includes("*")) return pattern === segment;
	let regex = SEGMENT_REGEX_CACHE.get(pattern);
	if (regex === undefined) {
		const source = pattern
			.split("*")
			.map((part) => part.replace(/[.+?^${}()|[\]\\]/gu, "\\$&"))
			.join("[^/]*");
		regex = new RegExp(`^${source}$`, "u");
		SEGMENT_REGEX_CACHE.set(pattern, regex);
	}
	return regex.test(segment);
}

function prefixMatches(pattern: readonly string[], dir: readonly string[]) {
	for (let index = 0; index < dir.length; index++) {
		const part = pattern[index];
		const segment = dir[index];
		if (part === undefined || segment === undefined) return false;
		if (!segmentMatches(part, segment)) return false;
	}
	return true;
}

export function matchesWorkspaceGlob(
	dir: string,
	globs: readonly string[],
): boolean {
	const segments = segmentsOf(dir);
	for (const glob of globs) {
		const pattern = patternOf(glob);
		if (pattern.length === segments.length && prefixMatches(pattern, segments))
			return true;
	}
	return false;
}

export function isWorkspaceContainer(
	dir: string,
	globs: readonly string[],
): boolean {
	const segments = segmentsOf(dir);
	for (const glob of globs) {
		const pattern = patternOf(glob);
		if (pattern.length > segments.length && prefixMatches(pattern, segments))
			return true;
	}
	return false;
}

export function isWorkspaceSlot(
	dir: string,
	globs: readonly string[],
): boolean {
	return matchesWorkspaceGlob(dir, globs) && !isWorkspaceContainer(dir, globs);
}

export function workspaceSlotFor(
	path: string,
	globs: readonly string[],
): string | undefined {
	const segments = segmentsOf(path);
	for (let length = segments.length; length > 0; length--) {
		const dir = segments.slice(0, length).join("/");
		if (isWorkspaceSlot(dir, globs)) return dir;
	}
	return undefined;
}

export function packageDirFor(
	path: string,
	lookup: WorkspaceLookup = {},
): string | undefined {
	const root = lookup.root ?? REPO_ROOT;
	const globs = lookup.globs ?? readWorkspaceGlobs(root);
	const exists =
		lookup.exists ?? ((file: string) => existsSync(join(root, file)));
	const segments = segmentsOf(path);
	for (let length = segments.length; length > 0; length--) {
		const dir = segments.slice(0, length).join("/");
		if (isWorkspaceSlot(dir, globs) && exists(`${dir}/package.json`))
			return dir;
	}
	return undefined;
}

function childDirectories(absolute: string): string[] {
	try {
		return readdirSync(absolute, { withFileTypes: true })
			.filter(
				(entry) =>
					entry.isDirectory() &&
					entry.name !== "node_modules" &&
					!entry.name.startsWith("."),
			)
			.map((entry) => entry.name)
			.sort();
	} catch {
		return [];
	}
}

export function expandWorkspaceGlob(
	glob: string,
	root: string = REPO_ROOT,
): string[] {
	let dirs = [""];
	for (const pattern of segmentsOf(glob)) {
		dirs = dirs.flatMap((dir) =>
			pattern.includes("*")
				? childDirectories(join(root, dir))
						.filter((name) => segmentMatches(pattern, name))
						.map((name) => posix.join(dir, name))
				: [posix.join(dir, pattern)],
		);
	}
	return dirs.filter((dir) => {
		try {
			return statSync(join(root, dir)).isDirectory();
		} catch {
			return false;
		}
	});
}

export function listPackageDirs(
	root: string = REPO_ROOT,
	globs: readonly string[] = readWorkspaceGlobs(root),
): string[] {
	const dirs = new Set<string>();
	for (const glob of globs) {
		for (const dir of expandWorkspaceGlob(glob, root)) {
			if (isWorkspaceContainer(dir, globs)) continue;
			if (existsSync(join(root, dir, "package.json"))) dirs.add(dir);
		}
	}
	return [...dirs].sort();
}

type PackageManifest = {
	readonly name?: string;
	readonly scripts?: Record<string, string>;
	readonly dependencies?: unknown;
	readonly devDependencies?: unknown;
	readonly peerDependencies?: unknown;
	readonly optionalDependencies?: unknown;
};

const tagOf = Object.prototype.toString;

function isRecord<T>(value: T): value is T & PackageManifest {
	return tagOf.call(value) === "[object Object]";
}

function namedManifest(dir: string, root: string) {
	const manifest: unknown = JSON.parse(
		readFileSync(join(root, dir, "package.json"), "utf8"),
	);
	if (!isRecord(manifest)) return undefined;
	const name = manifest.name;
	if (tagOf.call(name) !== "[object String]" || !name) return undefined;
	return { name, manifest };
}

export function readWorkspaceInventory(root: string = REPO_ROOT) {
	const globs = parseWorkspaceGlobs(
		readFileSync(join(root, "pnpm-workspace.yaml"), "utf8"),
	);
	return listPackageDirs(root, globs).flatMap((dir) => {
		const entry = namedManifest(dir, root);
		if (!entry) return [];
		const { name, manifest } = entry;
		const dependencies = [
			manifest.dependencies,
			manifest.devDependencies,
			manifest.peerDependencies,
			manifest.optionalDependencies,
		].flatMap((block) => (isRecord(block) ? Object.keys(block) : []));
		return [{ name, dir, dependencies, scripts: manifest.scripts ?? {} }];
	});
}

export function packageNameOf(
	dir: string,
	root: string = REPO_ROOT,
): string | undefined {
	try {
		return namedManifest(dir, root)?.name;
	} catch {
		return undefined;
	}
}

export function packageDirsByName(
	root: string = REPO_ROOT,
	globs: readonly string[] = readWorkspaceGlobs(root),
): Map<string, string | undefined> {
	const dirs = new Map<string, string | undefined>();
	for (const dir of listPackageDirs(root, globs)) {
		const name = packageNameOf(dir, root);
		if (name === undefined) continue;
		dirs.set(name, dirs.has(name) ? undefined : dir);
	}
	return dirs;
}

export function packageDirForName(
	name: string,
	root: string = REPO_ROOT,
): string | undefined {
	return packageDirsByName(root).get(name);
}
