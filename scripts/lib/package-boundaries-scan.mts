import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";

import {
	databaseDriverOf,
	detectWorkspaceCycles,
	mergeWorkspaceEdges,
	parseWorkspaceEdge,
	providerSdkOf,
	validateBoundaryImports,
	type WorkspaceEdge,
} from "../../packages/internal/testing/conformance/src/boundaries.ts";
import { defaultLintCacheDir } from "./lint-cache.mts";
import {
	type ModuleFactsCache,
	moduleFactsCache,
} from "./module-facts-cache.mts";
import type { BoundaryVerdict } from "./package-boundaries-verdict.mts";
import { readModule } from "./test-import-specifiers.mts";
import { listPackageDirs } from "./workspace-packages.mts";

const BOUNDARY_ROOTS: ReadonlySet<string> = new Set([
	"packages",
	"apps",
	"tools",
]);

function listPackageJsonFiles(root: string): string[] {
	return listPackageDirs(root)
		.filter((dir) => BOUNDARY_ROOTS.has(dir.split("/")[0] ?? ""))
		.map((dir) => join(root, dir, "package.json"))
		.sort();
}

function packagePathFromJson(root: string, packageJsonPath: string): string {
	return relative(root, dirname(packageJsonPath)).replaceAll("\\", "/");
}

function packageNameOf(specifier: string): string {
	const parts = specifier.split("/");
	return (
		specifier.startsWith("@") ? parts.slice(0, 2) : parts.slice(0, 1)
	).join("/");
}

function edgeTarget(
	specifier: string,
	packageMap: Map<string, string>,
): string | undefined {
	return (
		packageMap.get(packageNameOf(specifier)) ??
		databaseDriverOf(specifier) ??
		providerSdkOf(specifier)
	);
}

function collectDeclaredEdges(
	root: string,
	packageJsonPath: string,
	packageMap: Map<string, string>,
): WorkspaceEdge[] {
	const pkg = JSON.parse(readFileSync(packageJsonPath, "utf8")) as {
		dependencies?: Record<string, string>;
		devDependencies?: Record<string, string>;
		optionalDependencies?: Record<string, string>;
		peerDependencies?: Record<string, string>;
	};

	const from = packagePathFromJson(root, packageJsonPath);
	const edges: WorkspaceEdge[] = [];
	const runtimeNames = new Set([
		...Object.keys(pkg.dependencies ?? {}),
		...Object.keys(pkg.optionalDependencies ?? {}),
		...Object.keys(pkg.peerDependencies ?? {}),
	]);
	const depSections: readonly [Record<string, string> | undefined, boolean][] =
		[
			[pkg.dependencies, false],
			[pkg.optionalDependencies, false],
			[pkg.peerDependencies, false],
			[pkg.devDependencies, true],
		];

	for (const [section, isDevSection] of depSections) {
		if (!section) {
			continue;
		}

		for (const [name] of Object.entries(section)) {
			const to = edgeTarget(name, packageMap);
			if (!to) {
				continue;
			}

			const dev = isDevSection && !runtimeNames.has(name);
			edges.push(parseWorkspaceEdge(dev ? { from, to, dev } : { from, to }));
		}
	}

	return edges;
}

const SOURCE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/u;

function collectSourceEdges(
	root: string,
	packageDir: string,
	packageMap: Map<string, string>,
	facts: ModuleFactsCache,
): WorkspaceEdge[] {
	const srcDir = join(packageDir, "src");
	const edges: WorkspaceEdge[] = [];
	const from = relative(root, packageDir).replaceAll("\\", "/");

	function walk(dir: string): void {
		for (const name of readdirSync(dir)) {
			const fullPath = join(dir, name);
			const stats = statSync(fullPath, { throwIfNoEntry: false });

			if (stats === undefined) {
				continue;
			}

			if (stats.isDirectory()) {
				walk(fullPath);
				continue;
			}

			if (!SOURCE_FILE.test(name)) {
				continue;
			}

			const source = readFileSync(fullPath, "utf8");
			const file = relative(root, fullPath).replaceAll("\\", "/");
			const { imports } = facts.read(file, source, () =>
				readModule(source, file),
			);

			for (const { specifier } of imports) {
				const to = edgeTarget(specifier, packageMap);
				if (!to || to === from) {
					continue;
				}

				edges.push(parseWorkspaceEdge({ from, to }));
			}
		}
	}

	if (statSync(srcDir, { throwIfNoEntry: false })?.isDirectory() === true) {
		walk(srcDir);
	}

	return edges;
}

export function validateBoundaries(root: string): BoundaryVerdict {
	const facts = moduleFactsCache(root, defaultLintCacheDir(root));
	const packageJsonFiles = listPackageJsonFiles(root);
	const packageMap = new Map<string, string>();

	for (const packageJsonPath of packageJsonFiles) {
		const pkg = JSON.parse(readFileSync(packageJsonPath, "utf8")) as {
			name?: string;
		};
		if (pkg.name?.startsWith("@hobo/")) {
			packageMap.set(pkg.name, packagePathFromJson(root, packageJsonPath));
		}
	}

	const discovered: WorkspaceEdge[] = [];

	for (const packageJsonPath of packageJsonFiles) {
		const packageDir = dirname(packageJsonPath);

		discovered.push(
			...collectDeclaredEdges(root, packageJsonPath, packageMap),
			...collectSourceEdges(root, packageDir, packageMap, facts),
		);
	}
	facts.save();

	const edges = mergeWorkspaceEdges(discovered);
	const boundary = validateBoundaryImports(edges);
	const cycles = detectWorkspaceCycles(edges);
	return {
		edges: edges.map((edge) => ({ from_path: edge.from, to_path: edge.to })),
		violations: [...boundary.violations, ...cycles.violations],
		errors: [...boundary.errors, ...cycles.errors],
	};
}
