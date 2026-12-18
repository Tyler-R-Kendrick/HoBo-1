import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";

export const GRAPH_SOURCE = /\.(?:[cm]?[jt]s|[jt]sx|astro|vue|svelte)$/u;

const SPECIFIER_PATTERNS = [
	/(?:^|[^.\w$])(?:import|export)\s[^'"`;]*?\sfrom\s*["']([^"'\n]+)["']/gmu,
	/(?:^|[^.\w$])import\s*["']([^"'\n]+)["']/gmu,
	/(?:^|[^.\w$])(?:import|require)\s*\(\s*["']([^"'\n]+)["']\s*\)/gmu,
];
const SOURCE_EXTENSIONS = [
	".ts",
	".tsx",
	".mts",
	".cts",
	".d.ts",
	".js",
	".jsx",
	".mjs",
	".cjs",
	".json",
];
const JS_TO_TS = new Map([
	[".js", [".ts", ".tsx"]],
	[".jsx", [".tsx"]],
	[".mjs", [".mts"]],
	[".cjs", [".cts"]],
]);
const BUILTINS = new Set(builtinModules);
const PACKAGE_NAME = /"name"\s*:\s*"([^"]+)"/u;
const LOCKFILE = "pnpm-lock.yaml";
const MODULE_SPECIFIER = /^[^\s,;'"`${}()]+$/u;

export function importSpecifiers(source: string): string[] {
	const found = new Set<string>();
	for (const pattern of SPECIFIER_PATTERNS) {
		for (const match of source.matchAll(pattern)) {
			const specifier = match[1];
			if (specifier !== undefined && MODULE_SPECIFIER.test(specifier)) {
				found.add(specifier);
			}
		}
	}
	return [...found].sort();
}

export interface ImportGraph {
	readonly edges: ReadonlyMap<string, readonly string[]>;
	readonly unresolved: ReadonlyMap<string, readonly string[]>;
}

function specifierCachePath(cacheDir: string): string {
	return path.join(cacheDir, "imports.cache");
}

function readSpecifierCache(
	cacheDir: string | undefined,
): Map<string, string[]> {
	const entries = new Map<string, string[]>();
	if (cacheDir === undefined) return entries;
	const file = specifierCachePath(cacheDir);
	if (!existsSync(file)) return entries;
	for (const line of readFileSync(file, "utf8").split("\n")) {
		const [id, ...specifiers] = line.split("\t");
		if (id) entries.set(id, specifiers);
	}
	return entries;
}

function writeSpecifierCache(
	cacheDir: string | undefined,
	entries: ReadonlyMap<string, readonly string[]>,
): void {
	if (cacheDir === undefined) return;
	mkdirSync(cacheDir, { recursive: true });
	const lines = [...entries].map(([id, specifiers]) =>
		[id, ...specifiers].join("\t"),
	);
	writeFileSync(specifierCachePath(cacheDir), lines.join("\n"));
}

class Resolver {
	readonly #tracked: ReadonlySet<string>;
	readonly #workspaces = new Map<string, string>();
	readonly #nearest = new Map<string, string | undefined>();
	readonly #packageSources = new Map<string, string[]>();
	readonly #installedMemo = new Map<string, boolean>();
	readonly #manifests = new Map<string, string>();
	readonly #root: string;

	constructor(root: string, tracked: ReadonlySet<string>) {
		this.#root = root;
		this.#tracked = tracked;
		for (const file of tracked) {
			if (path.posix.basename(file) !== "package.json") continue;
			if (file.includes("node_modules/")) continue;
			const name = PACKAGE_NAME.exec(
				readFileSync(path.join(root, file), "utf8"),
			)?.[1];
			const dir = path.posix.dirname(file);
			if (name !== undefined && !this.#workspaces.has(name)) {
				this.#workspaces.set(name, dir === "." ? "" : dir);
			}
		}
	}

	nearest(dir: string, name: string): string | undefined {
		const memo = `${dir}\0${name}`;
		if (this.#nearest.has(memo)) return this.#nearest.get(memo);
		const candidate = dir === "." || dir === "" ? name : `${dir}/${name}`;
		const found = this.#tracked.has(candidate)
			? candidate
			: dir === "." || dir === ""
				? undefined
				: this.nearest(path.posix.dirname(dir), name);
		this.#nearest.set(memo, found);
		return found;
	}

	#exported(manifest: string, subpath: string): string | undefined {
		let text = this.#manifests.get(manifest);
		if (text === undefined) {
			text = readFileSync(path.join(this.#root, manifest), "utf8");
			this.#manifests.set(manifest, text);
		}
		const key = subpath === "" ? "." : `./${subpath}`;
		const escaped = key.replace(/[.*+?^${}()|[\]\\/]/gu, "\\$&");
		const target = new RegExp(
			`"${escaped}"\\s*:\\s*(?:\\{[^}]*?"(?:types|import|default)"\\s*:\\s*)?"([^"]+)"`,
			"u",
		).exec(text)?.[1];
		if (target === undefined) return undefined;
		return path.posix
			.normalize(target)
			.replace(/^dist\//u, "src/")
			.replace(/(?:\.d)?\.[cm]?[jt]sx?$/u, "");
	}

	#installed(dir: string, name: string): boolean {
		if (name.startsWith("#") || !/^(?:@[\w.-]+\/)?[\w.-]+$/u.test(name)) {
			return false;
		}
		const memo = `${dir}\0${name}`;
		const cached = this.#installedMemo.get(memo);
		if (cached !== undefined) return cached;
		const local = path.join(this.#root, dir, "node_modules", name);
		const shared = path.join(this.#root, "node_modules", name);
		const found = existsSync(local) || existsSync(shared);
		this.#installedMemo.set(memo, found);
		return found;
	}

	#firstTracked(base: string): string | undefined {
		const candidates = [base];
		const extension = path.posix.extname(base);
		for (const swap of JS_TO_TS.get(extension) ?? []) {
			candidates.push(base.slice(0, -extension.length) + swap);
		}
		for (const suffix of SOURCE_EXTENSIONS) candidates.push(base + suffix);
		for (const suffix of SOURCE_EXTENSIONS) {
			candidates.push(`${base}/index${suffix}`);
		}
		return candidates.find((candidate) => this.#tracked.has(candidate));
	}

	#sourcesUnder(dir: string): string[] {
		const cached = this.#packageSources.get(dir);
		if (cached !== undefined) return cached;
		const prefix = dir === "" ? "" : `${dir}/`;
		const sources = [...this.#tracked]
			.filter((file) => file.startsWith(prefix) && GRAPH_SOURCE.test(file))
			.sort();
		this.#packageSources.set(dir, sources);
		return sources;
	}

	resolve(from: string, specifier: string): string[] | undefined {
		if (specifier.startsWith(".")) {
			const base = path.posix.normalize(
				path.posix.join(path.posix.dirname(from), specifier),
			);
			const found = this.#firstTracked(base);
			return found === undefined ? undefined : [found];
		}
		if (specifier.startsWith("node:") || BUILTINS.has(specifier)) return [];
		const parts = specifier.split("/");
		const width = specifier.startsWith("@") ? 2 : 1;
		const name = parts.slice(0, width).join("/");
		const subpath = parts.slice(width).join("/");
		const dir = this.#workspaces.get(name);
		if (dir === undefined) {
			const owner = this.nearest(path.posix.dirname(from), "package.json");
			const ownerDir = owner === undefined ? "" : path.posix.dirname(owner);
			const local = ownerDir === "." ? "" : ownerDir;
			if (this.#installed(local, name)) return [LOCKFILE];
			return local === "" ? undefined : this.#sourcesUnder(local);
		}
		const prefix = dir === "" ? "" : `${dir}/`;
		const manifest = `${prefix}package.json`;
		const exported = this.#exported(manifest, subpath);
		const entry =
			(exported === undefined
				? undefined
				: this.#firstTracked(`${prefix}${exported}`)) ??
			(subpath === ""
				? (this.#firstTracked(`${prefix}src/index`) ??
					this.#firstTracked(`${prefix}index`))
				: (this.#firstTracked(`${prefix}src/${subpath}`) ??
					this.#firstTracked(`${prefix}${subpath}`)));
		return entry === undefined
			? [manifest, ...this.#sourcesUnder(dir)]
			: [manifest, entry];
	}
}

export function buildImportGraph(
	root: string,
	contentIds: ReadonlyMap<string, string>,
	cacheDir: string | undefined,
): ImportGraph {
	const tracked = new Set(contentIds.keys());
	const resolver = new Resolver(root, tracked);
	const known = readSpecifierCache(cacheDir);
	const seen = new Map<string, string[]>();
	const edges = new Map<string, string[]>();
	const unresolved = new Map<string, string[]>();
	for (const [file, id] of contentIds) {
		if (!GRAPH_SOURCE.test(file)) continue;
		let specifiers = known.get(id);
		if (specifiers === undefined) {
			specifiers = importSpecifiers(
				readFileSync(path.join(root, file), "utf8"),
			);
		}
		seen.set(id, specifiers);
		const targets = new Set<string>();
		const missing: string[] = [];
		const dir = path.posix.dirname(file);
		for (const context of ["package.json", "tsconfig.json"]) {
			const found = resolver.nearest(dir, context);
			if (found !== undefined) targets.add(found);
		}
		for (const specifier of specifiers) {
			const resolved = resolver.resolve(file, specifier);
			if (resolved === undefined) missing.push(specifier);
			else for (const target of resolved) targets.add(target);
		}
		targets.delete(file);
		edges.set(
			file,
			[...targets].filter((target) => tracked.has(target)).sort(),
		);
		if (missing.length > 0) unresolved.set(file, missing);
	}
	const changed =
		seen.size !== known.size || [...seen.keys()].some((id) => !known.has(id));
	if (changed) writeSpecifierCache(cacheDir, seen);
	return { edges, unresolved };
}

function stronglyConnected(
	nodes: readonly string[],
	edges: ReadonlyMap<string, readonly string[]>,
): string[][] {
	const index = new Map<string, number>();
	const low = new Map<string, number>();
	const onStack = new Set<string>();
	const stack: string[] = [];
	const components: string[][] = [];
	let counter = 0;
	for (const start of nodes) {
		if (index.has(start)) continue;
		const work: [string, number][] = [[start, 0]];
		index.set(start, counter);
		low.set(start, counter);
		counter++;
		stack.push(start);
		onStack.add(start);
		while (work.length > 0) {
			const frame = work[work.length - 1];
			if (frame === undefined) break;
			const [node, next] = frame;
			const targets = edges.get(node) ?? [];
			if (next < targets.length) {
				frame[1] = next + 1;
				const target = targets[next];
				if (target === undefined) continue;
				if (!index.has(target)) {
					index.set(target, counter);
					low.set(target, counter);
					counter++;
					stack.push(target);
					onStack.add(target);
					work.push([target, 0]);
				} else if (onStack.has(target)) {
					low.set(node, Math.min(low.get(node) ?? 0, index.get(target) ?? 0));
				}
				continue;
			}
			work.pop();
			const parent = work[work.length - 1];
			if (parent !== undefined) {
				low.set(
					parent[0],
					Math.min(low.get(parent[0]) ?? 0, low.get(node) ?? 0),
				);
			}
			if (low.get(node) === index.get(node)) {
				const component: string[] = [];
				let member: string | undefined;
				do {
					member = stack.pop();
					if (member === undefined) break;
					onStack.delete(member);
					component.push(member);
				} while (member !== node);
				components.push(component.sort());
			}
		}
	}
	return components;
}

export function dependencyKeys(
	graph: ImportGraph,
	contentIds: ReadonlyMap<string, string>,
): Map<string, string> {
	const nodes = [...contentIds.keys()].sort();
	const components = stronglyConnected(nodes, graph.edges);
	const componentOf = new Map<string, number>();
	for (const [position, component] of components.entries()) {
		for (const member of component) componentOf.set(member, position);
	}
	const componentKeys: string[] = [];
	for (const component of components) {
		const hash = createHash("sha256");
		const children = new Set<string>();
		for (const member of component) {
			hash.update(`${member}\0${contentIds.get(member) ?? ""}\0`);
			for (const specifier of graph.unresolved.get(member) ?? []) {
				hash.update(`?${specifier}\0`);
			}
			for (const target of graph.edges.get(member) ?? []) {
				const position = componentOf.get(target);
				const key =
					position === undefined ? undefined : componentKeys[position];
				if (key !== undefined) children.add(key);
			}
		}
		for (const child of [...children].sort()) hash.update(`>${child}\0`);
		componentKeys.push(hash.digest("hex"));
	}
	const keys = new Map<string, string>();
	for (const file of nodes) {
		const position = componentOf.get(file);
		const key = position === undefined ? undefined : componentKeys[position];
		if (key !== undefined) keys.set(file, key);
	}
	return keys;
}

export function dependents(
	graph: ImportGraph,
	changed: readonly string[],
): Set<string> {
	const reverse = new Map<string, string[]>();
	for (const [file, targets] of graph.edges) {
		for (const target of targets) {
			const sources = reverse.get(target);
			if (sources === undefined) reverse.set(target, [file]);
			else sources.push(file);
		}
	}
	const affected = new Set<string>();
	const queue = [...changed];
	for (const [file, specifiers] of graph.unresolved) {
		const dir = path.posix.dirname(file);
		const bases = specifiers
			.filter((specifier) => specifier.startsWith("."))
			.map((specifier) =>
				path.posix.normalize(path.posix.join(dir, specifier)),
			);
		const touched = changed.some((target) =>
			bases.some(
				(base) =>
					target === base ||
					target.startsWith(`${base}.`) ||
					target.startsWith(`${base}/`) ||
					target.startsWith(base.replace(/\.[cm]?jsx?$/u, ".")),
			),
		);
		if (touched) queue.push(file);
	}
	while (queue.length > 0) {
		const file = queue.pop();
		if (file === undefined || affected.has(file)) continue;
		affected.add(file);
		for (const source of reverse.get(file) ?? []) queue.push(source);
	}
	return affected;
}

function treeDigest(contentIds: ReadonlyMap<string, string>): string {
	const hash = createHash("sha256");
	for (const file of [...contentIds.keys()].sort()) {
		hash.update(`${file}\0${contentIds.get(file) ?? ""}\0`);
	}
	return hash.digest("hex");
}

export interface DependencyIndex {
	readonly keys: ReadonlyMap<string, string>;
	readonly graph: () => ImportGraph;
}

export function dependencyIndex(
	root: string,
	contentIds: ReadonlyMap<string, string>,
	cacheDir: string | undefined,
): DependencyIndex {
	let graph: ImportGraph | undefined;
	const build = () => {
		graph ??= buildImportGraph(root, contentIds, cacheDir);
		return graph;
	};
	const digest = treeDigest(contentIds);
	const file =
		cacheDir === undefined ? undefined : path.join(cacheDir, "keys.cache");
	if (file !== undefined && existsSync(file)) {
		const lines = readFileSync(file, "utf8").split("\n");
		if (lines[0] === digest) {
			const keys = new Map<string, string>();
			for (const line of lines.slice(1)) {
				const [name, key] = line.split("\t");
				if (name && key) keys.set(name, key);
			}
			return { keys, graph: build };
		}
	}
	const keys = dependencyKeys(build(), contentIds);
	if (file !== undefined && cacheDir !== undefined) {
		mkdirSync(cacheDir, { recursive: true });
		const lines = [digest];
		for (const [name, key] of keys) lines.push(`${name}\t${key}`);
		writeFileSync(file, lines.join("\n"));
	}
	return { keys, graph: build };
}
