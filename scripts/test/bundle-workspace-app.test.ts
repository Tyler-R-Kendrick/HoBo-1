import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { it } from "vitest";
import {
	appPath,
	bundleWorkspaceApp,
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
		appPath("packages/internal/core/patterns/dist/catalog.js", "apps/cli"),
		"_.._/_.._/packages/internal/core/patterns/dist/catalog.js",
	);
});

it("points each workspace module's import.meta.url at its path in the bundle", () => {
	assert.equal(
		rewriteImportMeta(
			"dirname(fileURLToPath(import.meta.url))",
			"_.._/_.._/packages/internal/core/patterns/dist/catalog.js",
		),
		'dirname(fileURLToPath(new URL("_.._/_.._/packages/internal/core/patterns/dist/catalog.js",__hoboBundleRoot).href))',
	);
});

it("rewrites only workspace modules, never installed packages", () => {
	assert.equal(
		workspaceModulePath(
			"/repo/packages/internal/core/patterns/dist/catalog.js",
			"/repo",
		),
		"packages/internal/core/patterns/dist/catalog.js",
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
		pnpmEntryOf(
			"/repo/node_modules/.pnpm/oxc-transform@0.162.0/node_modules/oxc-transform",
		),
		"/repo/node_modules/.pnpm/oxc-transform@0.162.0",
	);
	assert.throws(
		() => pnpmEntryOf("/repo/node_modules/oxc-transform"),
		/virtual store/u,
	);
});

it("keeps dependencies that bundled code loads by name at run time", () => {
	const manifest = {
		dependencies: {
			typescript: "6.0.3",
			"@bufbuild/buf": "1.76.0",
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
		await mkdir(join(root, "packages/internal/core/core"), { recursive: true });
		await writeFile(
			join(root, "packages/internal/core/core/package.json"),
			JSON.stringify({ name: "@hobo/core" }),
		);
		await writeFile(
			join(overlay, "sdk-overlay.json"),
			JSON.stringify([{ name: "@hobo-labs/core", workspace: "@hobo/core" }]),
		);
		const [core] = readOverlay(overlay, root);
		assert.deepEqual(core?.names, ["@hobo-labs/core"]);
		assert.equal(core?.workspaceDir, "packages/internal/core/core");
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

it("resolves aggregate SDK imports only from their verified source workspaces", async () => {
	const parent = await mkdtemp(join(tmpdir(), "hobo-sdk-"));
	const root = join(parent, "workspace");
	try {
		const overlay = join(root, "overlay");
		const name = "@hobo-labs/platform-sdk";
		const published = join(overlay, "node_modules", name);
		const outdir = join(root, "out");
		const write = async (file: string, body: string) => {
			await mkdir(dirname(file), { recursive: true });
			await writeFile(file, body);
		};
		const manifest = (directory: string, packageName: string) =>
			write(
				join(root, directory, "package.json"),
				JSON.stringify({ name: packageName, type: "module" }),
			);
		await write(
			join(root, "pnpm-workspace.yaml"),
			'packages:\n  - "apps/*"\n  - "packages/*"\n',
		);
		await manifest("apps/cli", "@hobo/cli");
		await manifest("packages/stations", "@hobo/stations");
		await write(
			join(overlay, "sdk-overlay.json"),
			JSON.stringify([{ name, workspace: "@hobo/stations" }]),
		);
		const origins = {
			"@hobo/cloud-kubernetes": { path: "packages/kubernetes" },
			"@hobo/iac-pulumi": { path: "packages/pulumi" },
		};
		const provenance = join(published, "BUNDLE-PROVENANCE.json");
		await write(provenance, JSON.stringify({ packages: origins }));
		await write(
			join(published, "package.json"),
			JSON.stringify({
				name,
				type: "module",
				exports: { "./*": "./dist/packages/*/dist/index.js" },
			}),
		);
		await write(
			join(root, "apps/cli/index.js"),
			'export { default as kube } from "@hobo-labs/platform-sdk/kubernetes"; export { default as iac } from "@hobo-labs/platform-sdk/pulumi";',
		);
		for (const [workspace, { path }] of Object.entries(origins)) {
			await manifest(path, workspace);
			const dep =
				workspace === "@hobo/cloud-kubernetes"
					? "yaml"
					: "@pulumi/pulumi/automation/index.js";
			await write(
				join(published, "dist", path, "dist/index.js"),
				"export {default} from " + JSON.stringify(dep) + ";",
			);
			const file = dep === "yaml" ? "yaml/index.js" : dep;
			await write(
				join(root, path, "node_modules", file),
				"export default " + JSON.stringify(workspace) + ";",
			);
		}
		await write(
			join(root, "apps/cli/node_modules/yaml/index.js"),
			'export default "wrong version";',
		);
		const options = {
			root,
			packageDir: "apps/cli",
			outdir,
			overlay,
			entries: ["index.js"],
		};
		execFileSync(
			process.execPath,
			[
				"--input-type=module",
				"-e",
				"const { bundleWorkspaceApp } = await import(process.argv[1]); await bundleWorkspaceApp(JSON.parse(process.argv[2]));",
				new URL("../release/bundle-workspace-app.mts", import.meta.url).href,
				JSON.stringify(options),
			],
			{ timeout: 8_000, killSignal: "SIGKILL" },
		);
		const result = await import(pathToFileURL(join(outdir, "index.js")).href);
		assert.equal(result.kube, "@hobo/cloud-kubernetes");
		assert.equal(result.iac, "@hobo/iac-pulumi");
		await manifest("..", "unrelated");
		const worker = join(root, "apps/ci/dist/isolated-owner-fetch-child.js");
		await write(worker, "export {};");
		await assert.rejects(bundleWorkspaceApp(options), /no workspace package/u);
		await rm(worker);
		await symlink(join(root, "missing"), worker);
		await assert.rejects(bundleWorkspaceApp(options), /invalid worker/u);
		const packages = readOverlay(overlay, root);
		assert.throws(
			() =>
				overlayOwner(
					packages,
					join(published, "dist/packages/pulumi-other/dist/index.js"),
				),
			/workspace/u,
		);
		await rm(provenance);
		assert.throws(
			() =>
				overlayOwner(
					readOverlay(overlay, root),
					join(published, "dist/packages/pulumi/dist/index.js"),
				),
			/workspace/u,
		);
		for (const path of [
			"packages/kubernetes",
			"packages/pulumi/../other",
			"../pulumi",
		]) {
			await write(
				provenance,
				JSON.stringify({ packages: { "@hobo/iac-pulumi": { path } } }),
			);
			assert.throws(() => readOverlay(overlay, root), /workspace/u);
		}
		await symlink(join(root, "apps/cli"), join(root, "packages/other"), "dir");
		await write(
			provenance,
			JSON.stringify({ packages: { "@hobo/cli": { path: "packages/other" } } }),
		);
		assert.throws(() => readOverlay(overlay, root), /workspace/u);
	} finally {
		await rm(parent, { recursive: true, force: true });
	}
});

it("bundles relative .node imports backed by JS modules while keeping native .node binaries external", async () => {
	const parent = await mkdtemp(join(tmpdir(), "hobo-node-addon-"));
	const root = join(parent, "workspace");
	const app = join(root, "apps/codegen");
	const outdir = join(parent, "out");
	try {
		await mkdir(join(app, "node_modules/@jsdevtools/ono/cjs"), {
			recursive: true,
		});
		await writeFile(
			join(app, "package.json"),
			JSON.stringify({ name: "@hobo/test-codegen", type: "module" }),
		);
		await writeFile(
			join(app, "node_modules/@jsdevtools/ono/package.json"),
			JSON.stringify({ name: "@jsdevtools/ono", main: "cjs/index.js" }),
		);
		await writeFile(
			join(app, "node_modules/@jsdevtools/ono/cjs/index.js"),
			'const iso = require("./isomorphic.node"); exports.tag = () => iso.label;',
		);
		await writeFile(
			join(app, "node_modules/@jsdevtools/ono/cjs/isomorphic.node.js"),
			'exports.label = "bundled-node-js";',
		);
		await writeFile(join(app, "native.node"), "ELF_BINARY_STUB");
		await writeFile(
			join(app, "index.js"),
			[
				'import { createRequire } from "node:module";',
				'import ono from "@jsdevtools/ono";',
				"const require = createRequire(import.meta.url);",
				"export const tag = ono.tag;",
				'export const loadNative = () => require("./native.node");',
			].join("\n"),
		);
		const manifest = await bundleWorkspaceApp({
			root,
			packageDir: "apps/codegen",
			outdir,
			entries: ["index.js"],
		});
		const bundled = await import(pathToFileURL(join(outdir, "index.js")).href);
		assert.equal(bundled.tag(), "bundled-node-js");
		assert.equal(
			Object.hasOwn(manifest.dependencies, "@jsdevtools/ono"),
			false,
		);
		assert.throws(() => bundled.loadNative());
	} finally {
		await rm(parent, { recursive: true, force: true });
	}
});
