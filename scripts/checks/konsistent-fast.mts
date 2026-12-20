#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import {
	type Dirent,
	existsSync,
	readdirSync,
	readFileSync,
	statSync,
} from "node:fs";
import path from "node:path";
import process from "node:process";
import {
	asList,
	asObject,
	asText,
	type JsonValue,
	parseJson,
} from "../lib/json-helpers.mts";

interface ConventionMust {
	readonly haveType?: string | undefined;
	readonly haveFiles?: readonly string[] | undefined;
}

interface Convention {
	readonly name: string;
	readonly paths: readonly string[];
	readonly must?: ConventionMust;
}

export interface FilesystemConventionResult {
	readonly checked: number;
	readonly violations: readonly string[];
	readonly delegated: boolean;
}

function parseFilesystemConfig(
	config: JsonValue,
): readonly Convention[] | undefined {
	const root = asObject(config);
	if (root === undefined) return undefined;
	const rawConventions = asList(root.conventions);
	if (rawConventions === undefined) return undefined;
	const conventions: Convention[] = [];
	for (const rawConvention of rawConventions) {
		const convention = asObject(rawConvention);
		if (convention === undefined) return undefined;
		const name = asText(convention.name);
		const rawPaths = asList(convention.paths);
		const must = asObject(convention.must);
		if (name === undefined || rawPaths === undefined || must === undefined)
			return undefined;
		const paths: string[] = [];
		for (const rawPath of rawPaths) {
			const entry = asText(rawPath);
			if (entry === undefined) return undefined;
			paths.push(entry);
		}
		for (const key of Object.keys(must)) {
			if (key !== "haveType" && key !== "haveFiles") return undefined;
		}
		const haveTypeRaw = must.haveType;
		let haveType: string | undefined;
		if (haveTypeRaw !== undefined) {
			const parsed = asText(haveTypeRaw);
			if (parsed !== "directory") return undefined;
			haveType = parsed;
		}
		const haveFilesRaw = must.haveFiles;
		let haveFiles: string[] | undefined;
		if (haveFilesRaw !== undefined) {
			const list = asList(haveFilesRaw);
			if (list === undefined) return undefined;
			haveFiles = [];
			for (const entry of list) {
				const text = asText(entry);
				if (text === undefined) return undefined;
				haveFiles.push(text);
			}
		}
		conventions.push({
			name,
			paths,
			must: { haveType, haveFiles },
		});
	}
	return conventions;
}

function expandPattern(root: string, pattern: string): string[] {
	const segments = pattern
		.replaceAll("\\", "/")
		.split("/")
		.filter((segment) => segment.length > 0);
	let current = [""];
	for (const segment of segments) {
		const isPlaceholder = /^\{[^/]+\}$/u.test(segment);
		const next: string[] = [];
		for (const base of current) {
			if (!isPlaceholder) {
				const candidate = base ? `${base}/${segment}` : segment;
				if (existsSync(path.join(root, candidate))) next.push(candidate);
				continue;
			}
			const dir = base ? path.join(root, base) : root;
			if (!existsSync(dir)) continue;
			let entries: readonly Dirent[];
			try {
				entries = readdirSync(dir, { withFileTypes: true });
			} catch {
				continue;
			}
			for (const entry of entries) {
				if (entry.name.startsWith(".")) continue;
				const candidate = base ? `${base}/${entry.name}` : entry.name;
				next.push(candidate);
			}
		}
		current = next;
	}
	return current;
}

export function checkFilesystemConventions(
	root: string,
): FilesystemConventionResult {
	const configPath = path.join(root, "konsistent.json");
	const conventions = parseFilesystemConfig(
		parseJson(readFileSync(configPath, "utf8")),
	);
	if (conventions === undefined) {
		return { checked: 0, violations: [], delegated: true };
	}
	const violations: string[] = [];
	const checkedSet = new Set<string>();
	for (const convention of conventions) {
		const positivePatterns: string[] = [];
		const negativePatterns: string[] = [];
		for (const rawPattern of convention.paths) {
			if (rawPattern.startsWith("!")) {
				negativePatterns.push(rawPattern.slice(1));
			} else {
				positivePatterns.push(rawPattern);
			}
		}
		const matched = new Map<string, boolean>();
		for (const pattern of positivePatterns) {
			const isWildcard = /\{[^/]+\}/u.test(pattern);
			for (const entry of expandPattern(root, pattern)) {
				matched.set(entry, isWildcard);
			}
		}
		const excluded = negativePatterns.flatMap((pattern) =>
			expandPattern(root, pattern).map((entry) =>
				entry.endsWith("/") ? entry.slice(0, -1) : entry,
			),
		);
		if (excluded.length > 0) {
			for (const entry of [...matched.keys()]) {
				if (excluded.some((ex) => entry === ex || entry.startsWith(`${ex}/`))) {
					matched.delete(entry);
				}
			}
		}
		const requiredFiles = convention.must?.haveFiles ?? [];
		const requireDirectory = convention.must?.haveType === "directory";
		for (const [entry, isWildcard] of [...matched.entries()].sort(([a], [b]) =>
			a < b ? -1 : a > b ? 1 : 0,
		)) {
			const full = path.join(root, entry);
			if (requireDirectory) {
				let isDir = false;
				try {
					isDir = statSync(full).isDirectory();
				} catch {
					isDir = false;
				}
				if (!isDir) {
					if (!isWildcard) {
						checkedSet.add(entry);
						violations.push(
							`[${convention.name}] ${entry}: expected directory`,
						);
					}
					continue;
				}
			}
			checkedSet.add(entry);
			for (const required of requiredFiles) {
				if (!existsSync(path.join(full, required))) {
					violations.push(
						`[${convention.name}] ${entry}: missing required "${required}"`,
					);
				}
			}
		}
	}
	return { checked: checkedSet.size, violations, delegated: false };
}

function main(): void {
	const root = process.cwd();
	const started = performance.now();
	const result = checkFilesystemConventions(root);
	if (result.delegated) {
		const bin = path.join(root, "node_modules", ".bin", "konsistent");
		const child = spawnSync(bin, process.argv.slice(2), {
			cwd: root,
			stdio: "inherit",
		});
		process.exit(child.status ?? 1);
	}
	const elapsed = Math.round(performance.now() - started);
	if (result.violations.length > 0) {
		for (const violation of result.violations) {
			process.stderr.write(`${violation}\n`);
		}
		process.exit(1);
	}
	process.stdout.write(
		`Checked ${result.checked} files in ${elapsed}ms. No violations found.\n`,
	);
}

const entry = process.argv[1];
if (entry && path.resolve(entry) === path.resolve(import.meta.filename)) {
	main();
}
