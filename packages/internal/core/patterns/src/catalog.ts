import { createHash } from "node:crypto";
import {
	existsSync,
	readdirSync,
	readFileSync,
	realpathSync,
	statSync,
} from "node:fs";
import {
	basename,
	dirname,
	isAbsolute,
	join,
	relative,
	resolve,
	sep,
} from "node:path";
import { fileURLToPath } from "node:url";

import type { PatternManifest } from "./_generated/patterns_pb.js";
import { parseAtomAsPattern } from "./atoms.js";
import { canonicalJson, parsePatternManifest } from "./parse.js";

export type PatternCatalog = {
	readonly root: string;
	readonly atomRoots?: readonly string[];
	readonly digest: string;
	readonly patterns: readonly PatternManifest[];
};

export function exactPatternMatches(
	patterns: readonly PatternManifest[],
	name: string,
): readonly PatternManifest[] {
	const ids = patterns.filter((pattern) => pattern.id === name);
	return ids.length > 0
		? ids
		: patterns.filter((pattern) => pattern.aliases.includes(name));
}

function contains(root: string, file: string): boolean {
	const child = relative(root, file);
	return child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}

function walkNamed(root: string, fileName: string): string[] {
	if (!existsSync(root)) return [];
	const boundary = realpathSync(root);
	const visited = new Set<string>();
	const files: string[] = [];
	function walk(dir: string): void {
		if (visited.has(dir)) return;
		visited.add(dir);
		for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
			a.name.localeCompare(b.name),
		)) {
			const path = join(dir, entry.name);
			if (entry.isSymbolicLink()) {
				const target = realpathSync(path);
				if (!contains(boundary, target)) continue;
				if (statSync(target).isDirectory()) walk(target);
				else if (entry.name === fileName) files.push(path);
			} else if (entry.isDirectory()) walk(path);
			else if (entry.isFile() && entry.name === fileName) files.push(path);
		}
	}
	walk(boundary);
	return files;
}

function renderingFile(manifest: string, sourcePath: string): string {
	const dir = realpathSync(dirname(manifest));
	const path = resolve(dir, sourcePath);
	if (
		isAbsolute(sourcePath) ||
		!contains(dir, path) ||
		(existsSync(path) && !contains(dir, realpathSync(path)))
	) {
		throw new Error(
			`rendering source escapes catalog directory: ${sourcePath}`,
		);
	}
	return path;
}

export function defaultCatalogRoot(): string {
	return join(dirname(fileURLToPath(import.meta.url)), "..", "patterns");
}

export function defaultAtomsRoot(): string {
	return join(dirname(fileURLToPath(import.meta.url)), "..", "atoms");
}

function finalizePattern(
	file: string,
	parsed: PatternManifest,
): PatternManifest {
	for (const rendering of parsed.renderings) {
		const body = renderingFile(file, rendering.sourcePath);
		if (!existsSync(body)) {
			throw new Error(
				`${parsed.id}: missing rendering ${rendering.sourcePath}`,
			);
		}
		rendering.contentDigest = createHash("sha256")
			.update(readFileSync(body))
			.digest("hex");
	}
	parsed.contentDigest = createHash("sha256")
		.update(
			canonicalJson({
				id: parsed.id,
				version: parsed.version,
				renderings: parsed.renderings.map((item) => item.contentDigest),
			}),
		)
		.digest("hex");
	return parsed;
}

export function loadPatternCatalog(
	options: {
		readonly root?: string;
		readonly atomsRoot?: string;
		readonly providerAtomRoots?: readonly string[];
	} = {},
): PatternCatalog {
	const root = options.root ?? defaultCatalogRoot();
	const atomRoots = [
		options.atomsRoot ?? defaultAtomsRoot(),
		...(options.providerAtomRoots ?? []),
	];
	const entries = [
		...walkNamed(root, "pattern.json").map((file) => ({
			file,
			pattern: finalizePattern(
				file,
				parsePatternManifest(JSON.parse(readFileSync(file, "utf8"))),
			),
		})),
		...atomRoots.flatMap((directory) =>
			walkNamed(directory, "meta.json").map((file) => ({
				file,
				pattern: finalizePattern(
					file,
					parseAtomAsPattern(
						JSON.parse(readFileSync(file, "utf8")),
						relative(directory, dirname(file)),
					),
				),
			})),
		),
	];
	const patterns = entries
		.map((entry) => entry.pattern)
		.sort((a, b) => a.id.localeCompare(b.id) || b.version - a.version);
	const digest = createHash("sha256")
		.update(
			canonicalJson(
				patterns.map((item) => ({
					id: item.id,
					version: item.version,
					digest: item.contentDigest,
				})),
			),
		)
		.digest("hex");
	const catalog = { root, atomRoots, digest, patterns };
	const index = new Map<string, string>();
	for (const { file, pattern } of entries) {
		const key = `${pattern.id}@${pattern.version}`;
		if (index.has(key)) throw new Error(`duplicate pattern ${key}`);
		index.set(key, file);
	}
	manifestIndexes.set(catalog, index);
	return catalog;
}

const manifestIndexes = new WeakMap<
	PatternCatalog,
	ReadonlyMap<string, string>
>();

function manifestIndex(catalog: PatternCatalog): ReadonlyMap<string, string> {
	const cached = manifestIndexes.get(catalog);
	if (cached) return cached;
	const index = new Map<string, string>();
	const roots = new Set([
		catalog.root,
		...(catalog.atomRoots ?? [defaultAtomsRoot()]),
	]);
	const files = new Set(
		[...roots].flatMap((root) => [
			...walkNamed(root, "pattern.json"),
			...walkNamed(root, "meta.json"),
		]),
	);
	for (const file of files) {
		const raw = JSON.parse(readFileSync(file, "utf8")) as {
			id?: string;
			version?: number;
		};
		if (!raw.id) continue;
		const version = basename(file) === "meta.json" ? 1 : raw.version;
		const key = `${raw.id}@${version ?? ""}`;
		if (index.has(key)) throw new Error(`duplicate pattern ${key}`);
		index.set(key, file);
	}
	manifestIndexes.set(catalog, index);
	return index;
}

export function readRenderingBody(
	catalog: PatternCatalog,
	pattern: PatternManifest,
	renderingId: string,
): string {
	const rendering = pattern.renderings.find(
		(item) => item.renderingId === renderingId,
	);
	if (!rendering) {
		throw new Error(`${pattern.id}: unknown rendering ${renderingId}`);
	}
	const index = manifestIndex(catalog);
	const file =
		index.get(`${pattern.id}@${pattern.version}`) ??
		index.get(`${pattern.id}@`);
	const body = file && renderingFile(file, rendering.sourcePath);
	if (!body || !existsSync(body)) {
		throw new Error(`${pattern.id}: catalog file missing`);
	}
	return readFileSync(body, "utf8");
}
