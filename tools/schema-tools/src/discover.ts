import { existsSync, readdirSync, readFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import type { DataModelPackage } from "./types.js";

async function listCueSchemas(dataModelsDir: string): Promise<string[]> {
	const entries = await readdir(dataModelsDir, { withFileTypes: true });
	return entries
		.filter((entry) => entry.isFile() && entry.name.endsWith(".cue"))
		.map((entry) => join(dataModelsDir, entry.name))
		.sort((left, right) => left.localeCompare(right));
}

const DISCOVERY_ROOTS_BESIDE_PACKAGES = ["apps", "examples", "tools"];

function workspaceGlobSegments(repoRoot: string): string[][] {
	const manifest = join(repoRoot, "pnpm-workspace.yaml");
	if (!existsSync(manifest)) return [];
	const globs: string[][] = [];
	let inPackages = false;
	for (const line of readFileSync(manifest, "utf8").split(/\r?\n/u)) {
		if (/^packages:\s*$/u.test(line)) {
			inPackages = true;
			continue;
		}
		if (!inPackages) continue;
		const entry = /^\s+-\s*["']?([^"'\s#]+)["']?\s*(?:#.*)?$/u.exec(line);
		if (entry?.[1]) {
			if (!entry[1].startsWith("!"))
				globs.push(entry[1].split("/").filter((part) => part !== ""));
			continue;
		}
		if (/^\S/u.test(line)) break;
	}
	return globs;
}

function isWorkspaceContainer(
	relativeDir: string,
	globs: readonly (readonly string[])[],
): boolean {
	if (relativeDir === "" || relativeDir.startsWith("..")) return false;
	const segments = relativeDir.split(sep);
	return globs.some(
		(glob) =>
			glob.length > segments.length &&
			segments.every(
				(segment, index) => glob[index] === "*" || glob[index] === segment,
			),
	);
}

function collectCandidates(
	repoRoot: string,
	root: string,
	globs: readonly (readonly string[])[],
	namePrefix: string,
): { name: string; packageDir: string }[] {
	const candidates: { name: string; packageDir: string }[] = [];
	const visit = (directory: string, prefix: string): void => {
		for (const name of readdirSyncSorted(directory)) {
			const packageDir = join(directory, name);
			if (isWorkspaceContainer(relative(repoRoot, packageDir), globs)) {
				visit(packageDir, `${prefix}${name}/`);
				continue;
			}
			candidates.push({ name: `${prefix}${name}`, packageDir });
		}
	};
	visit(root, namePrefix);
	return candidates;
}

export function discoverDataModelPackages(
	repoRoot: string,
	options: {
		packagesRoot?: string | undefined;
		filter?: string | undefined;
	} = {},
): DataModelPackage[] {
	const packagesRoot = resolve(
		options.packagesRoot ?? join(repoRoot, "packages"),
	);
	if (!existsSync(packagesRoot)) return [];

	const globs = workspaceGlobSegments(repoRoot);
	const candidates = collectCandidates(repoRoot, packagesRoot, globs, "");
	if (options.packagesRoot === undefined) {
		for (const root of DISCOVERY_ROOTS_BESIDE_PACKAGES) {
			const absolute = join(repoRoot, root);
			if (existsSync(absolute))
				candidates.push(
					...collectCandidates(repoRoot, absolute, globs, `${root}/`),
				);
		}
	}

	const filterDir = options.filter ? resolve(options.filter) : undefined;
	const discovered: DataModelPackage[] = [];
	for (const { name, packageDir } of candidates) {
		const dataModelsDir = join(packageDir, "data-models");
		if (!existsSync(join(dataModelsDir, "buf.yaml"))) continue;
		if (
			filterDir !== undefined &&
			packageDir !== filterDir &&
			!packageDir.startsWith(`${filterDir}${sep}`)
		)
			continue;

		discovered.push(
			Object.freeze({
				name,
				packageDir,
				dataModelsDir,
				generatedDir: join(packageDir, "src", "_generated"),
				cueSchemas: [],
			}),
		);
	}

	return discovered.sort((left, right) => left.name.localeCompare(right.name));
}

export async function hydrateCueSchemas(
	packages: readonly DataModelPackage[],
): Promise<DataModelPackage[]> {
	const hydrated: DataModelPackage[] = [];
	for (const pkg of packages) {
		hydrated.push(
			Object.freeze({
				...pkg,
				cueSchemas: Object.freeze(await listCueSchemas(pkg.dataModelsDir)),
			}),
		);
	}
	return hydrated;
}

function readdirSyncSorted(directory: string): string[] {
	return readdirSync(directory, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => entry.name)
		.sort((left, right) => left.localeCompare(right));
}
