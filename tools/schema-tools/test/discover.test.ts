import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	discoverDataModelPackages,
	hydrateCueSchemas,
} from "../src/discover.js";
import {
	makeTempRepo,
	REPO_ROOT,
	removeTempRepo,
} from "./support/temp-workspace.js";

async function scaffoldPackage(
	packagesRoot: string,
	name: string,
	options: { bufYaml?: boolean; cueFiles?: readonly string[] } = {},
): Promise<string> {
	const dataModels = join(packagesRoot, name, "data-models");
	await mkdir(dataModels, { recursive: true });
	if (options.bufYaml !== false) {
		await writeFile(join(dataModels, "buf.yaml"), "version: v2\n");
	}
	for (const cueFile of options.cueFiles ?? []) {
		await writeFile(join(dataModels, cueFile), "package data_models\n");
	}
	return join(packagesRoot, name);
}

async function writeWorkspaceGlobs(
	root: string,
	globs: readonly string[],
): Promise<void> {
	await writeFile(
		join(root, "pnpm-workspace.yaml"),
		`packages:\n${globs.map((glob) => `  - "${glob}"\n`).join("")}`,
	);
}

describe("discoverDataModelPackages", () => {
	it("discovers only packages whose data-models carry a buf.yaml marker", async () => {
		const root = await makeTempRepo({
			withBufTemplate: false,
		});
		try {
			const packagesRoot = join(root, "packages");
			await scaffoldPackage(packagesRoot, "alpha");
			await scaffoldPackage(packagesRoot, "beta", { bufYaml: false });
			const discovered = discoverDataModelPackages(root, { packagesRoot });
			expect(discovered.map((pkg) => pkg.name)).toEqual(["alpha"]);
		} finally {
			await removeTempRepo(root);
		}
	});

	it("descends one level into nested category containers with category-prefixed names", async () => {
		const root = await makeTempRepo({
			withBufTemplate: false,
		});
		try {
			await writeWorkspaceGlobs(root, [
				"packages/*",
				"packages/providers/*",
				"packages/runtimes/*",
			]);
			const packagesRoot = join(root, "packages");
			await scaffoldPackage(packagesRoot, "zeta");
			await scaffoldPackage(packagesRoot, join("providers", "gamma"));
			await scaffoldPackage(packagesRoot, join("runtimes", "delta"));
			const discovered = discoverDataModelPackages(root, { packagesRoot });
			expect(discovered.map((pkg) => pkg.name)).toEqual([
				"providers/gamma",
				"runtimes/delta",
				"zeta",
			]);
		} finally {
			await removeTempRepo(root);
		}
	});

	it("derives dataModelsDir and generatedDir from the package directory", async () => {
		const root = await makeTempRepo({
			withBufTemplate: false,
		});
		try {
			const packagesRoot = join(root, "packages");
			const packageDir = await scaffoldPackage(packagesRoot, "alpha");
			const [pkg] = discoverDataModelPackages(root, { packagesRoot });
			expect(pkg?.packageDir).toBe(packageDir);
			expect(pkg?.dataModelsDir).toBe(join(packageDir, "data-models"));
			expect(pkg?.generatedDir).toBe(join(packageDir, "src", "_generated"));
			expect(pkg?.cueSchemas).toEqual([]);
			expect(Object.isFrozen(pkg)).toBe(true);
		} finally {
			await removeTempRepo(root);
		}
	});

	it("applies --filter as a package directory or one of its ancestors", async () => {
		const root = await makeTempRepo({
			withBufTemplate: false,
		});
		try {
			const packagesRoot = join(root, "packages");
			await scaffoldPackage(packagesRoot, "alpha");
			const betaDir = await scaffoldPackage(packagesRoot, "beta");
			const filtered = discoverDataModelPackages(root, {
				packagesRoot,
				filter: betaDir,
			});
			expect(filtered.map((pkg) => pkg.name)).toEqual(["beta"]);
			await scaffoldPackage(packagesRoot, "beta-extra");
			expect(
				discoverDataModelPackages(root, {
					packagesRoot,
					filter: betaDir,
				}).map((pkg) => pkg.name),
			).toEqual(["beta"]);
			expect(
				discoverDataModelPackages(root, {
					packagesRoot,
					filter: packagesRoot,
				}).map((pkg) => pkg.name),
			).toEqual(["alpha", "beta", "beta-extra"]);
			const none = discoverDataModelPackages(root, {
				packagesRoot,
				filter: join(packagesRoot, "does-not-exist"),
			});
			expect(none).toEqual([]);
		} finally {
			await removeTempRepo(root);
		}
	});

	it("returns [] for a missing packages root", () => {
		expect(
			discoverDataModelPackages("/nonexistent-root", {
				packagesRoot: "/nonexistent-root/packages",
			}),
		).toEqual([]);
	});

	it("descends into packages/adapters, where an adapter opts into codegen the same way", async () => {
		const root = await makeTempRepo({
			withBufTemplate: false,
		});
		try {
			await writeWorkspaceGlobs(root, ["packages/*", "packages/adapters/*"]);
			const packagesRoot = join(root, "packages");
			await scaffoldPackage(packagesRoot, join("adapters", "adapter-sample"));
			await scaffoldPackage(packagesRoot, join("adapters", "adapter-plain"), {
				bufYaml: false,
			});
			const discovered = discoverDataModelPackages(root, { packagesRoot });
			expect(discovered.map((pkg) => pkg.name)).toEqual([
				"adapters/adapter-sample",
			]);
			expect(discovered[0]?.generatedDir).toBe(
				join(packagesRoot, "adapters", "adapter-sample", "src", "_generated"),
			);
		} finally {
			await removeTempRepo(root);
		}
	});

	it("descends into every family of a packages/internal/<family>/<member> layout and includes apps, examples and tools", async () => {
		const root = await makeTempRepo({
			withBufTemplate: false,
		});
		try {
			await writeWorkspaceGlobs(root, [
				"packages/internal/*/*",
				"packages/internal/providers/*/*",
				"apps/*",
				"examples/*",
				"tools/*",
			]);
			const packagesRoot = join(root, "packages");
			await scaffoldPackage(packagesRoot, join("internal", "ci", "core"));
			await scaffoldPackage(
				packagesRoot,
				join("internal", "providers", "ci", "gh-actions"),
			);
			await scaffoldPackage(
				packagesRoot,
				join("internal", "providers", "cloud", "aws"),
				{
					bufYaml: false,
				},
			);
			await scaffoldPackage(packagesRoot, join("internal", "ci", "vercel"));
			await scaffoldPackage(packagesRoot, join("internal", "data", "sqlite"), {
				bufYaml: false,
			});
			await scaffoldPackage(join(root, "apps"), "cli");
			await scaffoldPackage(join(root, "examples"), "cart");
			await scaffoldPackage(join(root, "tools"), "schema-tools");
			expect(discoverDataModelPackages(root).map((pkg) => pkg.name)).toEqual([
				"apps/cli",
				"examples/cart",
				"internal/ci/core",
				"internal/ci/vercel",
				"internal/providers/ci/gh-actions",
				"tools/schema-tools",
			]);
			expect(
				discoverDataModelPackages(root, { packagesRoot }).map(
					(pkg) => pkg.name,
				),
			).toEqual([
				"internal/ci/core",
				"internal/ci/vercel",
				"internal/providers/ci/gh-actions",
			]);
		} finally {
			await removeTempRepo(root);
		}
	});

	it("sees the real repo: core is in the codegen lane, runtime-local is documentation-only", () => {
		const discovered = discoverDataModelPackages(REPO_ROOT);
		const names = discovered.map((pkg) => pkg.name);
		expect(names).toContain("internal/core/kernel");
		expect(names).toContain("internal/core/app-scaffold");
		expect(names).toContain("internal/providers/ci/gh-actions");
		expect(names).toContain("tools/schema-tools");
		expect(names).not.toContain("internal/runtime/local");
	});
});

describe("hydrateCueSchemas", () => {
	it("lists only .cue files, sorted, as frozen absolute paths", async () => {
		const root = await makeTempRepo({
			withBufTemplate: false,
		});
		try {
			const packagesRoot = join(root, "packages");
			await scaffoldPackage(packagesRoot, "alpha", {
				cueFiles: ["zulu.cue", "alpha.cue"],
			});
			await writeFile(
				join(packagesRoot, "alpha", "data-models", "readme.md"),
				"not a schema\n",
			);
			const discovered = discoverDataModelPackages(root, { packagesRoot });
			const [pkg] = await hydrateCueSchemas(discovered);
			expect(pkg?.cueSchemas).toEqual([
				join(packagesRoot, "alpha", "data-models", "alpha.cue"),
				join(packagesRoot, "alpha", "data-models", "zulu.cue"),
			]);
			expect(Object.isFrozen(pkg?.cueSchemas)).toBe(true);
		} finally {
			await removeTempRepo(root);
		}
	});
});
