import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "vitest";
import {
	appPath,
	loadedAtRunTime,
	overlayOwner,
	packageName,
	parseBundleArgs,
	pnpmEntryOf,
	readOverlay,
	rewriteImportMeta,
	shippedFiles,
	workspaceClosure,
	workspaceModulePath,
} from "../release/bundle-workspace-app.mts";

it("lays out modules relative to the bundled package", () => {
	assert.equal(
		appPath("apps/cli/dist/bin/hobo.js", "apps/cli"),
		"dist/bin/hobo.js",
	);
	assert.equal(
		appPath("packages/core/patterns/dist/catalog.js", "apps/cli"),
		"_.._/_.._/packages/core/patterns/dist/catalog.js",
	);
});

it("points each workspace module's import.meta.url at its path in the bundle", () => {
	assert.equal(
		rewriteImportMeta(
			"dirname(fileURLToPath(import.meta.url))",
			"_.._/_.._/packages/core/patterns/dist/catalog.js",
		),
		'dirname(fileURLToPath(new URL("_.._/_.._/packages/core/patterns/dist/catalog.js",__hoboBundleRoot).href))',
	);
});

it("rewrites only workspace modules, never installed packages", () => {
	assert.equal(
		workspaceModulePath(
			"/repo/packages/core/patterns/dist/catalog.js",
			"/repo",
		),
		"packages/core/patterns/dist/catalog.js",
	);
	assert.equal(
		workspaceModulePath(
			"/repo/node_modules/.pnpm/x@1/node_modules/x/index.js",
			"/repo",
		),
		undefined,
	);
	assert.equal(workspaceModulePath("/elsewhere/index.js", "/repo"), undefined);
});

it("names the package an external import comes from", () => {
	assert.equal(packageName("esbuild"), "esbuild");
	assert.equal(packageName("@number0/iroh/index.js"), "@number0/iroh");
});

it("finds the pnpm store entry that holds an installed package", () => {
	assert.equal(
		pnpmEntryOf("/repo/node_modules/.pnpm/tsx@4.23.15/node_modules/tsx"),
		"/repo/node_modules/.pnpm/tsx@4.23.15",
	);
	assert.throws(() => pnpmEntryOf("/repo/node_modules/tsx"), /virtual store/u);
});

it("keeps dependencies that bundled code loads by name at run time", () => {
	const manifest = {
		dependencies: {
			typescript: "6.0.3",
			"@bufbuild/buf": "1.71.0",
			zod: "4.4.3",
			"@hobo/core": "workspace:*",
		},
	};
	const source = [
		'const ts = createRequire(import.meta.url)("typescript");',
		'const buf = require.resolve("@bufbuild/buf/package.json");',
		'import { z } from "zod";',
		'require("@hobo/core");',
	].join("\n");
	assert.deepEqual(loadedAtRunTime(manifest, source), [
		"typescript",
		"@bufbuild/buf",
	]);
});

it("parses entries, run-time packages and an output directory", () => {
	assert.deepEqual(
		parseBundleArgs([
			"tools/schema-tools",
			"/out",
			"--entry",
			"dist/cli.js",
			"--runtime",
			"@bufbuild/protoc-gen-es",
		]),
		{
			packageDir: "tools/schema-tools",
			entries: ["dist/cli.js"],
			runtime: ["@bufbuild/protoc-gen-es"],
			outdir: "/out",
		},
	);
	assert.deepEqual(
		parseBundleArgs([
			"apps/cli",
			"/out",
			"--entry",
			"dist/bin/hobo.js",
			"--exclude",
			"@bytecodealliance/jco",
		]),
		{
			packageDir: "apps/cli",
			entries: ["dist/bin/hobo.js"],
			outdir: "/out",
			exclude: ["@bytecodealliance/jco"],
		},
	);
	assert.throws(() => parseBundleArgs(["apps/cli"]), /usage/u);
});

it("ships data files and built clients, and follows workspace dependencies", async () => {
	const root = await mkdtemp(join(tmpdir(), "hobo-bundle-"));
	try {
		const app = join(root, "apps/app");
		const lib = join(root, "packages/lib");
		await mkdir(join(app, "dist/client"), { recursive: true });
		await mkdir(join(lib, "patterns"), { recursive: true });
		await writeFile(
			join(app, "package.json"),
			JSON.stringify({
				name: "app",
				files: ["dist"],
				dependencies: { lib: "workspace:*", zod: "4" },
			}),
		);
		await writeFile(
			join(lib, "package.json"),
			JSON.stringify({ name: "lib", files: ["dist", "patterns", "missing"] }),
		);
		assert.deepEqual(shippedFiles("packages/lib", root), ["patterns"]);
		assert.deepEqual(shippedFiles("apps/app", root), ["dist/client"]);
		assert.deepEqual([...workspaceClosure("apps/app", root)].sort(), [
			"apps/app",
			"packages/lib",
		]);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

it("maps SDK overlay packages to the workspace packages they were built from", async () => {
	const root = await mkdtemp(join(tmpdir(), "hobo-overlay-"));
	try {
		const overlay = join(root, "overlay");
		const published = join(overlay, "node_modules/@hobo-labs/core");
		await mkdir(published, { recursive: true });
		await mkdir(join(root, "packages/core/core"), { recursive: true });
		await writeFile(
			join(root, "packages/core/core/package.json"),
			JSON.stringify({ name: "@hobo/core" }),
		);
		await writeFile(
			join(overlay, "sdk-overlay.json"),
			JSON.stringify([{ name: "@hobo-labs/core", workspace: "@hobo/core" }]),
		);
		const [core] = readOverlay(overlay, root);
		assert.deepEqual(core?.names, ["@hobo-labs/core", "@hobo/core"]);
		assert.equal(core?.workspaceDir, "packages/core/core");
		const packages = readOverlay(overlay, root);
		assert.deepEqual(
			overlayOwner(packages, join(core?.directory ?? "", "dist/index.js")),
			core,
		);
		assert.equal(overlayOwner(packages, join(root, "elsewhere.js")), undefined);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
