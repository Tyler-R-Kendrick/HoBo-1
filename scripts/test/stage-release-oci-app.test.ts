import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { loadReleaseOciManifest } from "../lib/release-oci-contract.mts";
import { listPackageDirs } from "../lib/workspace-packages.mts";
import { makePluginReadable } from "../release/bundle-workspace-app.mts";
import { distributions } from "../release/distributions.mts";
import {
	COMPILE_CACHE_DIR,
	compileCacheEnv,
	compileCacheForUser,
	dropPackageFiles,
	moveExtractedPackageDir,
	RELEASE_IMAGE_UID,
	RELEASE_OCI_STAGE_SPECS,
	releaseOciAffectedImageIds,
	releaseOciBundleArgs,
	releaseOciDeployArgs,
	releaseOciDockerignore,
	releaseOciDockerignoreExcludes,
	releaseOciPluginArgs,
	releaseOciStagingLocation,
	releaseOciTurboBuildArgs,
	releasePnpmStore,
	sdkOverlayExtractRoot,
	stageReleaseOciApp,
	stubPackages,
} from "../release/stage-release-oci-app.mts";
import { SDK_PACKAGES } from "../release/stage-sdk-artifacts.mts";

const root = join(import.meta.dirname, "..", "..");

const NAMED_DOCUMENTS = new Set([
	"README.md",
	"readme.md",
	"CHANGELOG.md",
	"HISTORY.md",
	"DESIGN.md",
]);

const WorkspaceManifest = z.object({
	name: z.string().optional(),
	files: z.array(z.string()).default([]),
});

describe("release OCI app staging", () => {
	it("honors the runner's memory-aware Turbo limit when building release images", () => {
		const previous = process.env.HOBO_TURBO_CONCURRENCY;
		try {
			process.env.HOBO_TURBO_CONCURRENCY = "1";
			expect(
				releaseOciTurboBuildArgs("/no-checkout-needed", ["@hobo/core"]),
			).toContain("--concurrency=1");
		} finally {
			if (previous === undefined) delete process.env.HOBO_TURBO_CONCURRENCY;
			else process.env.HOBO_TURBO_CONCURRENCY = previous;
		}
	});

	it("always builds only the requested deployable closure", () => {
		const previousBase = process.env.HOBO_RELEASE_TURBO_BASE;
		try {
			process.env.HOBO_RELEASE_TURBO_BASE = "v0.0.0-alpha.2";
			expect(
				releaseOciTurboBuildArgs(
					"/no-checkout-needed",
					["@hobo/cli...", "@hobo/ci-gh-actions..."],
					{},
				),
			).toEqual([
				"exec",
				"turbo",
				"run",
				"build",
				"--filter=@hobo/cli...",
				"--filter=@hobo/ci-gh-actions...",
			]);
			expect(() => releaseOciTurboBuildArgs("/no-checkout-needed", [])).toThrow(
				/requires at least one image filter/,
			);
		} finally {
			if (previousBase === undefined)
				delete process.env.HOBO_RELEASE_TURBO_BASE;
			else process.env.HOBO_RELEASE_TURBO_BASE = previousBase;
		}
	});

	it("covers exactly the image ids in the release manifest", () => {
		const manifest = loadReleaseOciManifest(root);
		expect(Object.keys(RELEASE_OCI_STAGE_SPECS).sort()).toEqual(
			manifest.images.map((image) => image.id).sort(),
		);
	});

	it.each([
		["hobo-cli", "@hobo/cli", "@hobo/cli..."],
		["hobo-codegen", "@hobo/schema-tools", "@hobo/schema-tools..."],
		["hobo-ci-serve", "@hobo/ci-gh-actions", "@hobo/ci-gh-actions..."],
	])("stages %s as a deployed app", (imageId, packageName, buildFilter) => {
		expect(
			Object.entries(RELEASE_OCI_STAGE_SPECS).find(
				([id]) => id === imageId,
			)?.[1],
		).toMatchObject({
			kind: "deploy",
			packageName,
			buildFilter,
			appPath: "app",
		});
	});

	it("bundles every wrapper entrypoint", () => {
		for (const [imageId, spec] of Object.entries(RELEASE_OCI_STAGE_SPECS)) {
			if (!("bundle" in spec) || !spec.bundle || !("wrappers" in spec))
				continue;
			for (const wrapper of spec.wrappers ?? [])
				expect(spec.bundle.entries, `${imageId} ${wrapper.name}`).toContain(
					wrapper.entrypoint,
				);
		}
	});

	it.each([
		["hobo-codegen", ["dist/cli.js"], ["@bufbuild/protoc-gen-es"]],
		["hobo-ci-serve", ["dist/main.js"], undefined],
		[
			"hobo-cli",
			["dist/bin/hobo-launcher.js", "dist/bin/hobo.js", "dist/bin/hobo-mcp.js"],
			undefined,
		],
	])("bundles %s from its entry points", (imageId, entries, runtime) => {
		const spec = Object.entries(RELEASE_OCI_STAGE_SPECS).find(
			([id]) => id === imageId,
		)?.[1];
		expect(spec).toMatchObject({
			bundle: runtime === undefined ? { entries } : { entries, runtime },
		});
	});

	it("passes a bundle's entries and run-time packages to the bundler", () => {
		expect(
			releaseOciBundleArgs("/repo", "tools/schema-tools", "/stage/app", {
				entries: ["dist/cli.js"],
				runtime: ["@bufbuild/protoc-gen-es"],
			}),
		).toEqual([
			"--experimental-strip-types",
			"--no-warnings",
			"/repo/scripts/release/bundle-workspace-app.mts",
			"tools/schema-tools",
			"/stage/app",
			"--entry",
			"dist/cli.js",
			"--runtime",
			"@bufbuild/protoc-gen-es",
		]);
	});

	it("tells the bundler which packages to leave out", () => {
		expect(
			releaseOciBundleArgs("/repo", "apps/cli", "/stage/app", {
				entries: ["dist/bin/hobo.js"],
				exclude: ["@bytecodealliance/jco"],
			}).slice(-2),
		).toEqual(["--exclude", "@bytecodealliance/jco"]);
		expect(RELEASE_OCI_STAGE_SPECS["hobo-cli"].bundle.exclude).toEqual([
			"@bytecodealliance/jco",
			"@1password/sdk",
			"@bitwarden/sdk-napi",
			"@hobo/ci-agent",
			"@hobo/ci-agent/*",
			"@pulumi/pulumi",
			"@pulumi/pulumi/*",
			"@number0/iroh",
			"@number0/iroh/*",
			"tsrs",
			"oxc-transform",
			"oxc-transform/*",
			"@earendil-works/pi-coding-agent",
			"@agentv/core",
		]);
		expect(
			RELEASE_OCI_STAGE_SPECS["hobo-wasm-toolchain"].plugins.map(
				(plugin) => plugin.name,
			),
		).toEqual([
			"wasm-toolchain",
			"secret-store-1password",
			"secret-store-bitwarden",
		]);
	});

	it("stages a plugin through the bundler's plugin mode", () => {
		expect(
			releaseOciPluginArgs(
				"/repo",
				"packages/internal/runtime/wasm",
				"/stage/plugins/wasm-toolchain",
				["@bytecodealliance/jco"],
			),
		).toEqual([
			"--experimental-strip-types",
			"--no-warnings",
			"/repo/scripts/release/bundle-workspace-app.mts",
			"--plugin",
			"packages/internal/runtime/wasm",
			"/stage/plugins/wasm-toolchain",
			"@bytecodealliance/jco",
		]);
	});

	it.skipIf(process.platform === "win32")(
		"preserves executable plugin files and makes private staging readable by the image user",
		() => {
			const scratch = mkdtempSync(join(tmpdir(), "hobo-plugin-readability-"));
			try {
				const plugin = join(scratch, "plugin");
				const data = join(plugin, "package.json");
				const binary = join(plugin, "runner");
				const external = join(scratch, "external");
				mkdirSync(plugin, { mode: 0o700 });
				for (const [path, mode] of [
					[data, 0o600],
					[binary, 0o700],
					[external, 0o600],
				] as const) {
					writeFileSync(path, "");
					chmodSync(path, mode);
				}
				symlinkSync(external, join(plugin, "link"));
				makePluginReadable(plugin);
				expect(
					[plugin, data, binary, external].map(
						(path) => statSync(path).mode & 0o777,
					),
				).toEqual([0o755, 0o644, 0o755, 0o600]);
			} finally {
				rmSync(scratch, { recursive: true, force: true });
			}
		},
	);

	it("hands the bundler the SDK overlay when the image has one", () => {
		expect(
			releaseOciBundleArgs(
				"/repo",
				"apps/cli",
				"/stage/app",
				{ entries: ["dist/bin/hobo.js"] },
				"/stage/.sdk-overlay-x",
			).slice(-4),
		).toEqual([
			"--entry",
			"dist/bin/hobo.js",
			"--overlay",
			"/stage/.sdk-overlay-x",
		]);
	});

	it("limits every deploy to the build host architecture", () => {
		const storeDir = resolve("test-store/v10");
		const specs = Object.values(RELEASE_OCI_STAGE_SPECS).filter(
			(spec) => spec.kind === "deploy",
		);
		expect(specs).toHaveLength(3);
		for (const spec of specs) {
			const appDir = join("staging", spec.appPath);
			expect(releaseOciDeployArgs(spec.packageName, appDir, storeDir)).toEqual([
				"--filter",
				spec.packageName,
				"deploy",
				"--prod",
				"--prefer-offline",
				"--config.inject-workspace-packages=true",
				"--cpu=current",
				"--os=current",
				"--libc=current",
				"--store-dir",
				storeDir,
				appDir,
			]);
		}
	});

	it("stages on a same-device store with hardlinks", () => {
		const storeDir = resolve("test-store");
		const options = {
			root,
			env: {
				npm_config_store_dir: storeDir,
				GITHUB_RUN_ID: "123",
				GITHUB_JOB: "release",
				GITHUB_RUN_ATTEMPT: "2",
			},
			stat: () => ({ dev: 1 }),
			mkdir: () => undefined,
		};
		const location = releaseOciStagingLocation("hobo-cli", options);
		expect(location).toEqual({
			stagingRoot: join(
				storeDir,
				".hobo-release-staging/hobo-cli/123-release-2",
			),
			hardlink: true,
			storeDir,
		});
		expect(releaseOciStagingLocation("hobo-cli", options)).toEqual(location);
		expect(
			releaseOciDeployArgs("@hobo/cli", "app", storeDir, location.hardlink),
		).toContain("--config.package-import-method=hardlink");
	});

	it("uses the configured store when pnpm is unavailable", () => {
		const storeDir = resolve("/pnpm-store");
		const emptyPath = mkdtempSync(join(tmpdir(), "hobo-no-pnpm-"));
		try {
			expect(
				releasePnpmStore(root, {
					npm_config_store_dir: storeDir,
					PATH: emptyPath,
				}),
			).toBe(storeDir);
		} finally {
			rmSync(emptyPath, { recursive: true, force: true });
		}
	});

	it("pins the workspace store for a deployment on another filesystem", () => {
		const storeDir = releasePnpmStore(root);
		const target = mkdtempSync(join(tmpdir(), "hobo-release-store-"));
		try {
			const { packageManager } = JSON.parse(
				readFileSync(join(root, "package.json"), "utf8"),
			);
			writeFileSync(
				join(target, "package.json"),
				JSON.stringify({ packageManager }),
			);
			const result = spawnSync("pnpm", ["store", "path", "--silent"], {
				cwd: target,
				encoding: "utf8",
				env: { ...process.env, npm_config_store_dir: storeDir },
			});
			expect(result.status, result.stderr).toBe(0);
			expect(result.stdout.trim()).toBe(storeDir);
			expect(releaseOciDeployArgs("@hobo/cli", target, storeDir)).toContain(
				storeDir,
			);
			expect(() =>
				releaseOciDeployArgs("@hobo/cli", target, "relative"),
			).toThrow();
		} finally {
			rmSync(target, { recursive: true, force: true });
		}
	});

	it("resolves an explicitly configured store to pnpm's versioned path", () => {
		const configured = mkdtempSync(join(tmpdir(), "hobo-configured-store-"));
		try {
			const env = { ...process.env, npm_config_store_dir: configured };
			const storeDir = releasePnpmStore(root, env);
			const result = spawnSync("pnpm", ["store", "path", "--silent"], {
				cwd: root,
				encoding: "utf8",
				env,
			});
			expect(result.status, result.stderr).toBe(0);
			expect(storeDir).toBe(result.stdout.trim());
			expect(storeDir).not.toBe(configured);
		} finally {
			rmSync(configured, { recursive: true, force: true });
		}
	});

	it("keeps in-repo staging and default imports without a store", () => {
		expect(releaseOciStagingLocation("hobo-cli", { root, env: {} })).toEqual({
			stagingRoot: join(root, "deploy/release/images/.staging/hobo-cli"),
			hardlink: false,
		});
	});

	it("keeps in-repo staging when the store is on another device", () => {
		const storeDir = resolve("test-store");
		expect(
			releaseOciStagingLocation("hobo-cli", {
				root,
				env: { npm_config_store_dir: storeDir },
				stat: (path) => ({ dev: path === storeDir ? 1 : 2 }),
				mkdir: () => undefined,
			}),
		).toEqual({
			stagingRoot: join(root, "deploy/release/images/.staging/hobo-cli"),
			hardlink: false,
		});
	});

	it("stages executable wrappers for package entrypoints", () => {
		expect(RELEASE_OCI_STAGE_SPECS["hobo-cli"]).toMatchObject({
			wrappers: [
				{ name: "hobo", entrypoint: "dist/bin/hobo-launcher.js" },
				{ name: "hobo-mcp", entrypoint: "dist/bin/hobo-mcp.js" },
			],
		});
		expect(RELEASE_OCI_STAGE_SPECS["hobo-codegen"]).toMatchObject({
			wrappers: [{ name: "hobo-codegen", entrypoint: "dist/cli.js" }],
			stub: ["typescript", "@typescript/vfs", "prettier"],
		});
	});

	it("stages SDK tarballs, site output, and the MCP dependency marker", () => {
		expect(RELEASE_OCI_STAGE_SPECS["hobo-sdk"]).toEqual({
			kind: "sdk",
			artifactsPath: "artifacts",
		});
		expect(RELEASE_OCI_STAGE_SPECS["hobo-site"]).toEqual({
			kind: "site",
			distPath: "dist",
			configPath: "httpd.conf",
		});
		expect(RELEASE_OCI_STAGE_SPECS["hobo-mcp"]).toEqual({
			kind: "mcp",
			markerPath: ".hobo-cli-candidate",
		});
	});

	it("refuses to stage an image outside the affected allowlist", () => {
		const fixtureRoot = mkdtempSync(join(tmpdir(), "hobo-release-affected-"));
		try {
			expect(releaseOciAffectedImageIds({})).toBeUndefined();
			expect(
				releaseOciAffectedImageIds({
					HOBO_RELEASE_OCI_AFFECTED_IMAGE_IDS: " hobo-cli  hobo-mcp ",
				}),
			).toEqual(["hobo-cli", "hobo-mcp"]);
			expect(() =>
				stageReleaseOciApp("hobo-site", join(fixtureRoot, "blocked"), {
					root,
					skipBuild: true,
					env: { HOBO_RELEASE_OCI_AFFECTED_IMAGE_IDS: "hobo-cli hobo-mcp" },
				}),
			).toThrow(
				/release image hobo-site is not in HOBO_RELEASE_OCI_AFFECTED_IMAGE_IDS/,
			);
			stageReleaseOciApp("hobo-mcp", join(fixtureRoot, "allowed"), {
				root,
				env: { HOBO_RELEASE_OCI_AFFECTED_IMAGE_IDS: "hobo-cli hobo-mcp" },
			});
			expect(
				readFileSync(join(fixtureRoot, "allowed/.hobo-cli-candidate"), "utf8"),
			).toBe("hobo-cli:candidate\n");
			stageReleaseOciApp("hobo-mcp", join(fixtureRoot, "namespaced"), {
				root,
				cliCandidateRef: "hobo-cli:candidate-hobo-mcp",
			});
			expect(
				readFileSync(
					join(fixtureRoot, "namespaced/.hobo-cli-candidate"),
					"utf8",
				),
			).toBe("hobo-cli:candidate-hobo-mcp\n");
		} finally {
			rmSync(fixtureRoot, { recursive: true, force: true });
		}
	});

	it("fails clearly when the site build output is missing", () => {
		const fixtureRoot = mkdtempSync(join(tmpdir(), "hobo-release-site-"));
		try {
			expect(() =>
				stageReleaseOciApp("hobo-site", join(fixtureRoot, "staging"), {
					root: join(fixtureRoot, "checkout"),
					skipBuild: true,
				}),
			).toThrow(/site build output missing: .*site\/dist/);
		} finally {
			rmSync(fixtureRoot, { recursive: true, force: true });
		}
	});

	it("delegates one SDK prerequisites build and forwards explicit build reuse", () => {
		const fixture = mkdtempSync(join(tmpdir(), "hobo-release-sdk-stage-"));
		try {
			const checkout = join(fixture, "checkout");
			const release = join(checkout, "scripts/release");
			mkdirSync(release, { recursive: true });
			writeFileSync(
				join(release, "stage-sdk-artifacts.mts"),
				`import { writeFileSync } from "node:fs";
writeFileSync(process.argv[2] + ".args", JSON.stringify(process.argv.slice(3)));`,
			);
			const bin = join(fixture, "bin");
			mkdirSync(bin);
			writeFileSync(join(bin, "pnpm"), "#!/bin/sh\nexit 7\n", { mode: 0o755 });
			const stagingModule = new URL(
				"../release/stage-release-oci-app.mts",
				import.meta.url,
			).href;
			for (const skipBuild of [false, true]) {
				const output = join(fixture, String(skipBuild));
				const result = spawnSync(
					process.execPath,
					[
						"--no-warnings",
						"--input-type=module",
						"-e",
						`import { stageReleaseOciApp } from ${JSON.stringify(stagingModule)};
stageReleaseOciApp("hobo-sdk", process.argv[1], { root: process.argv[2], skipBuild: process.argv[3] === "true" });`,
						output,
						checkout,
						String(skipBuild),
					],
					{
						encoding: "utf8",
						env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
					},
				);
				expect(result.status, result.stderr).toBe(0);
				expect(
					JSON.parse(readFileSync(join(output, "artifacts.args"), "utf8")),
				).toEqual(skipBuild ? ["--skip-build"] : []);
			}
		} finally {
			rmSync(fixture, { recursive: true, force: true });
		}
	});

	it("allowlists only staged artifacts in each docker context", () => {
		expect(releaseOciDockerignore(RELEASE_OCI_STAGE_SPECS["hobo-cli"])).toBe(
			[
				"*",
				"!.dockerignore",
				"!app/",
				"!app/**",
				"!app/bin/",
				"!app/bin/**",
				"app/**/*.map",
				"app/pnpm-lock.yaml",
				"app/node_modules/**/*.d.ts",
				"app/node_modules/**/*.d.mts",
				"app/node_modules/**/*.d.cts",
				"!app/node_modules/**/@hobo/**/*.d.ts",
				"!app/node_modules/**/@hobo/**/*.d.mts",
				"!app/node_modules/**/@hobo/**/*.d.cts",
				"app/node_modules/**/src/**/*.ts",
				"app/node_modules/**/src/**/*.tsx",
				"!app/node_modules/**/@hobo/**/*.ts",
				"!app/node_modules/**/@hobo/**/*.tsx",
				"app/**/dist/**/*.d.ts",
				"app/**/dist/**/*.d.mts",
				"app/**/dist/**/*.d.cts",
				"app/**/*.tsbuildinfo",
				"app/**/test/**",
				"app/**/__tests__/**",
				"app/**/README.md",
				"app/**/readme.md",
				"app/**/CHANGELOG.md",
				"app/**/HISTORY.md",
				"app/**/DESIGN.md",
				"app/node_modules/**/.github/**",
				"app/node_modules/**/docs/**",
				"app/node_modules/**/ajv/lib/**/*.ts",
				"app/node_modules/**/lodash/core.js",
				"app/node_modules/**/lodash/lodash.min.js",
				"app/node_modules/**/js-yaml/dist/browser/**",
				"app/node_modules/**/*.flow",
				"app/node_modules/**/*.c",
				"app/node_modules/**/*.h",
				"app/node_modules/**/*.cc",
				"app/node_modules/**/@distilled.cloud/*/src/**",
				"app/node_modules/**/typescript/lib/*/diagnosticMessages.generated.json",
				"app/node_modules/**/typescript/lib/tsserver.js",
				"app/node_modules/**/typescript/lib/tsserverlibrary.js",
				"app/node_modules/**/sql.js/dist/*-debug.js",
				"app/node_modules/**/sql.js/dist/*-debug.wasm",
				"app/node_modules/**/vitest/**",
				"app/node_modules/**/@vitest/**",
				"app/node_modules/**/@types/**",
				"app/node_modules/**/@bufbuild/buf/bin/protoc-gen-buf-breaking",
				"app/node_modules/**/@bufbuild/buf/bin/protoc-gen-buf-lint",
				"app/node_modules/**/bin/protoc-gen-buf-breaking",
				"app/node_modules/**/bin/protoc-gen-buf-lint",
				"app/node_modules/**/typescript/lib/tsc.js",
				"app/node_modules/**/typescript/lib/_tsc.js",
				"app/node_modules/**/typescript/lib/typingsInstaller.js",
				"app/node_modules/**/typescript/lib/watchGuard.js",
				"app/node_modules/**/@rivetkit/engine-cli-linux-x64-musl/**",
				"app/node_modules/**/@libsql/linux-x64-musl/**",
				"app/node_modules/**/@bytecodealliance/componentize-js/lib/*.debug.wasm",
				"app/node_modules/**/@cloudflare/workerd-linux-64/**",
				"app/node_modules/**/@rolldown/**",
				"app/node_modules/**/@img/sharp-libvips-*/**",
				"app/node_modules/**/@img/sharp-*/**",
				"app/node_modules/**/lightningcss-*/**",
				"app/node_modules/**/@electric-sql/pglite/**",
				"app/node_modules/**/@openai/codex/**",
				"app/node_modules/**/@github/copilot-linux-x64/**",
				"",
			].join("\n"),
		);
		expect(releaseOciDockerignore(RELEASE_OCI_STAGE_SPECS["hobo-sdk"])).toBe(
			"*\n!.dockerignore\n!artifacts/\n!artifacts/**\n",
		);
		expect(releaseOciDockerignore(RELEASE_OCI_STAGE_SPECS["hobo-site"])).toBe(
			"*\n!.dockerignore\n!dist/\n!dist/**\n!httpd.conf\n",
		);
		expect(releaseOciDockerignore(RELEASE_OCI_STAGE_SPECS["hobo-mcp"])).toBe(
			"*\n!.dockerignore\n!.hobo-cli-candidate\n",
		);
	});

	it("reads a .dockerignore the way Docker does", () => {
		const rules = "*\n!keep/\n!keep/**\nkeep/**/*.log\n# note\n\n!keep/x.log\n";
		const excluded = (path: string) =>
			releaseOciDockerignoreExcludes(rules, path);
		expect(excluded("other/file")).toBe(true);
		expect(excluded("keep")).toBe(false);
		expect(excluded("keep/a/b/file.js")).toBe(false);
		expect(excluded("keep/a/b/run.log")).toBe(true);
		expect(excluded("keep/run.log")).toBe(true);
		expect(excluded("keep/x.log")).toBe(false);
		expect(releaseOciDockerignoreExcludes("a/**/t/**\n", "a/b/t/c/d")).toBe(
			true,
		);
		expect(releaseOciDockerignoreExcludes("a/**/t/**\n", "a/t/c")).toBe(true);
		expect(releaseOciDockerignoreExcludes("a/**/t/**\n", "a/tt/c")).toBe(false);
		expect(releaseOciDockerignoreExcludes("a.b\n", "axb")).toBe(false);
	});

	it("keeps everything outside the staged artifacts out of each context", () => {
		for (const spec of Object.values(RELEASE_OCI_STAGE_SPECS)) {
			const rules = releaseOciDockerignore(spec);
			for (const stray of [
				"Dockerfile",
				"package.json",
				"node_modules/zod/index.js",
				".git/config",
				"apps/cli/src/index.ts",
				"app-old/dist/index.js",
			])
				expect(
					releaseOciDockerignoreExcludes(rules, stray),
					`${spec.kind}: ${stray}`,
				).toBe(true);
			expect(releaseOciDockerignoreExcludes(rules, ".dockerignore")).toBe(
				false,
			);
		}
	});

	it("leaves every path a release Dockerfile copies in its context", () => {
		for (const [id, spec] of Object.entries(RELEASE_OCI_STAGE_SPECS)) {
			const rules = releaseOciDockerignore(spec);
			const dockerfile = readFileSync(
				join(root, "deploy/release/images", id, "Dockerfile"),
				"utf8",
			);
			const sources = dockerfile
				.split("\n")
				.filter((line) => /^COPY\s/u.test(line) && !/--from=/u.test(line))
				.flatMap((line) =>
					line
						.split(/\s+/u)
						.slice(1)
						.filter((word) => !word.startsWith("--"))
						.slice(0, -1),
				);
			if (spec.kind !== "mcp") expect(sources.length, id).toBeGreaterThan(0);
			for (const source of sources)
				expect(
					releaseOciDockerignoreExcludes(rules, source),
					`${id}: COPY ${source}`,
				).toBe(false);
			const staged: string[] = [];
			switch (spec.kind) {
				case "deploy":
					staged.push(
						"app/package.json",
						"app/dist/index.js",
						"app/dist/bin/hobo.js",
						"app/node_modules/zod/index.cjs",
						"app/node_modules/.pnpm/pg@8.0.0/node_modules/pg/lib/native/index.js",
						"app/node_modules/@hobo/runtime-wit/wit/world.wit",
						"app/node_modules/x/build/Release/addon.node",
						"app/node_modules/x/dist/module.wasm",
						...("wrappers" in spec ? spec.wrappers : []).flatMap((wrapper) => [
							`app/bin/${wrapper.name}`,
							`app/${wrapper.entrypoint}`,
						]),
					);
					break;
				case "sdk":
					staged.push(`${spec.artifactsPath}/hobo-labs-core-0.0.0.tgz`);
					break;
				case "site":
					staged.push(`${spec.distPath}/docs/index.html`, spec.configPath);
					break;
				case "mcp":
					staged.push(spec.markerPath);
					break;
				case "plugin":
					for (const plugin of spec.plugins)
						staged.push(
							`plugins/${plugin.name}/node_modules/.pnpm/x@1/node_modules/x/index.js`,
							`plugins/${plugin.name}/node_modules/x/core.wasm`,
						);
					break;
			}
			for (const path of staged)
				expect(
					releaseOciDockerignoreExcludes(rules, path),
					`${id}: ${path}`,
				).toBe(false);
		}
	});

	it("drops only build noise from a deploy context", () => {
		const rules = releaseOciDockerignore(RELEASE_OCI_STAGE_SPECS["hobo-cli"]);
		for (const noise of [
			"app/dist/index.js.map",
			"app/dist/index.d.ts",
			"app/node_modules/@hobo/core/dist/index.d.ts",
			"app/node_modules/@hobo/core/tsconfig.tsbuildinfo",
			"app/node_modules/zod/dist/v4/index.d.mts",
			"app/node_modules/zod/dist/v4/index.d.cts",
			"app/node_modules/zod/v4/index.d.cts.map",
			"app/node_modules/resolve/test/core.js",
			"app/node_modules/.pnpm/qs@6.0.0/node_modules/qs/test/parse.js",
			"app/node_modules/x/src/__tests__/a.js",
			"app/README.md",
			"app/node_modules/@hobo/core/README.md",
			"app/node_modules/ms/readme.md",
			"app/node_modules/zod/CHANGELOG.md",
			"app/pnpm-lock.yaml",
			"app/node_modules/typescript/lib/lib.dom.d.ts",
			"app/node_modules/.pnpm/better-sqlite3@12.11.1/node_modules/better-sqlite3/deps/sqlite3/sqlite3.c",
			"app/node_modules/.pnpm/@distilled.cloud+cloudflare@1.0.0/node_modules/@distilled.cloud/cloudflare/src/services/zero_trust.ts",
			"app/node_modules/typescript/lib/ru/diagnosticMessages.generated.json",
			"app/node_modules/x/.github/workflows/ci.yml",
			"app/node_modules/x/docs/api.md",
			"app/node_modules/typescript/lib/tsserver.js",
			"app/node_modules/typescript/lib/tsserverlibrary.js",
			"app/node_modules/sql.js/dist/sql-wasm-debug.js",
			"app/node_modules/sql.js/dist/sql-wasm-debug.wasm",
			"app/node_modules/.pnpm/vitest@4.1.9/node_modules/vitest/dist/chunks/cli.js",
			"app/node_modules/.pnpm/@vitest+runner@4.1.9/node_modules/@vitest/runner/dist/index.js",
			"app/node_modules/@types/node/fs.d.ts",
			"app/node_modules/.pnpm/@bufbuild+buf@1.66.1/node_modules/@bufbuild/buf/bin/protoc-gen-buf-breaking",
			"app/node_modules/.pnpm/@bufbuild+buf@1.66.1/node_modules/@bufbuild/buf/bin/protoc-gen-buf-lint",
			"app/node_modules/bin/protoc-gen-buf-breaking",
			"app/node_modules/bin/protoc-gen-buf-lint",
			"app/node_modules/.pnpm/effect@4.1.4/node_modules/effect/src/Effect.ts",
			"app/node_modules/typescript/lib/tsc.js",
			"app/node_modules/typescript/lib/_tsc.js",
			"app/node_modules/typescript/lib/typingsInstaller.js",
			"app/node_modules/typescript/lib/watchGuard.js",
			"app/node_modules/.pnpm/@rivetkit+engine-cli-linux-x64-musl@3.0.0/node_modules/@rivetkit/engine-cli-linux-x64-musl/rivet-engine",
			"app/node_modules/.pnpm/@libsql+linux-x64-musl@0.5.29/node_modules/@libsql/linux-x64-musl/index.node",
			"app/node_modules/.pnpm/@bytecodealliance+componentize-js@0.21.0/node_modules/@bytecodealliance/componentize-js/lib/starlingmonkey_embedding.debug.wasm",
			"app/node_modules/.pnpm/@cloudflare+workerd-linux-64@1.20261026.1/node_modules/@cloudflare/workerd-linux-64/bin/workerd",
			"app/node_modules/.pnpm/@rolldown+binding-linux-x64-gnu@1.2.16/node_modules/@rolldown/binding-linux-x64-gnu/rolldown-binding.linux-x64-gnu.node",
			"app/node_modules/.pnpm/@img+sharp-libvips-linux-x64@1.3.4/node_modules/@img/sharp-libvips-linux-x64/lib/libvips-cpp.so.8.18.7",
			"app/node_modules/.pnpm/lightningcss-linux-x64-gnu@1.32.0/node_modules/lightningcss-linux-x64-gnu/lightningcss.linux-x64-gnu.node",
			"app/node_modules/.pnpm/@electric-sql+pglite@0.4.3/node_modules/@electric-sql/pglite/dist/pglite.wasm",
			"app/node_modules/.pnpm/@openai+codex@0.136.0-linux-x64/node_modules/@openai/codex/vendor/x86_64-unknown-linux-musl/bin/codex",
			"app/node_modules/.pnpm/@github+copilot-linux-x64@1.0.70/node_modules/@github/copilot-linux-x64/copilot",
		])
			expect(releaseOciDockerignoreExcludes(rules, noise), noise).toBe(true);
	});

	it("keeps third-party licence texts in a deploy context", () => {
		const rules = releaseOciDockerignore(RELEASE_OCI_STAGE_SPECS["hobo-cli"]);
		for (const text of [
			"app/LICENSE",
			"app/node_modules/esbuild/LICENSE.md",
			"app/node_modules/ms/license.md",
			"app/node_modules/.pnpm/jose@6.0.0/node_modules/jose/LICENSE.md",
			"app/node_modules/x/NOTICE.md",
			"app/node_modules/x/ThirdPartyNotices.md",
		])
			expect(releaseOciDockerignoreExcludes(rules, text), text).toBe(false);
	});

	it("keeps every data file a workspace package ships in a deploy context", () => {
		const rules = releaseOciDockerignore(RELEASE_OCI_STAGE_SPECS["hobo-cli"]);
		const walk = (path: string): string[] =>
			statSync(path).isDirectory()
				? readdirSync(path).flatMap((name) => walk(join(path, name)))
				: [path];
		let checked = 0;
		for (const directory of listPackageDirs(root).filter((dir) =>
			/^(?:packages|apps|tools)\//u.test(dir),
		)) {
			const packageRoot = join(root, directory);
			const manifestPath = join(packageRoot, "package.json");
			if (!existsSync(manifestPath)) continue;
			const { name, files } = WorkspaceManifest.parse(
				JSON.parse(readFileSync(manifestPath, "utf8")),
			);
			if (!name) continue;
			for (const entry of files) {
				if (entry === "dist" || !existsSync(join(packageRoot, entry))) continue;
				for (const file of walk(join(packageRoot, entry))) {
					if (NAMED_DOCUMENTS.has(basename(file))) continue;
					const shipped = relative(packageRoot, file).replaceAll("\\", "/");
					for (const base of [
						`app/node_modules/${name}`,
						`app/node_modules/.pnpm/pkg@0.0.0/node_modules/${name}`,
					])
						expect(
							releaseOciDockerignoreExcludes(rules, `${base}/${shipped}`),
							`${name}: ${shipped}`,
						).toBe(false);
					checked++;
				}
			}
		}
		expect(
			releaseOciDockerignoreExcludes(
				rules,
				"app/node_modules/@hobo/patterns/patterns/starter/cli/api/project/app.test.ts.tpl",
			),
		).toBe(false);
		expect(
			existsSync(
				join(
					root,
					"packages/internal/core/patterns/patterns/starter/cli/api/project/app.test.ts.tpl",
				),
			),
		).toBe(true);
		expect(checked).toBeGreaterThan(50);
	});

	it("writes .dockerignore into the staged context", () => {
		const stagingRoot = mkdtempSync(join(tmpdir(), "hobo-release-stage-"));
		try {
			stageReleaseOciApp("hobo-mcp", stagingRoot, { root });
			expect(readFileSync(join(stagingRoot, ".dockerignore"), "utf8")).toBe(
				releaseOciDockerignore(RELEASE_OCI_STAGE_SPECS["hobo-mcp"]),
			);
		} finally {
			rmSync(stagingRoot, { recursive: true, force: true });
		}
	});

	it("builds every allowlisted SDK package", () => {
		const roots = new Set(
			distributions.flatMap((d) =>
				Object.values(d.entries).map((spec) =>
					spec.split("/").slice(0, 2).join("/"),
				),
			),
		);
		for (const name of ["core", "sdk", "engine", "platform-sdk"])
			roots.add("@hobo-labs/" + name);
		expect(new Set(SDK_PACKAGES)).toEqual(roots);
		expect(SDK_PACKAGES.length).toBe(roots.size);
	});

	it("uses an overlay temp dir under the deploy app (same device as node_modules)", () => {
		const appDir = mkdtempSync(join(tmpdir(), "hobo-overlay-root-"));
		try {
			mkdirSync(appDir, { recursive: true });
			const extractRoot = sdkOverlayExtractRoot(appDir);
			expect(extractRoot.startsWith(appDir)).toBe(true);
			expect(extractRoot).toContain(".sdk-overlay-");
		} finally {
			rmSync(appDir, { recursive: true, force: true });
		}
	});

	it("copies extracted package dir when rename hits EXDEV", () => {
		const rootDir = mkdtempSync(join(tmpdir(), "hobo-exdev-move-"));
		const pkgDir = join(rootDir, "src", "package");
		const target = join(rootDir, "dest", "@hobo-labs", "core");
		mkdirSync(pkgDir, { recursive: true });
		writeFileSync(join(pkgDir, "package.json"), '{"name":"@hobo-labs/core"}');
		const calls: string[] = [];
		moveExtractedPackageDir(pkgDir, target, {
			renameSync: () => {
				throw Object.assign(new Error("cross-device"), { code: "EXDEV" });
			},
			cpSync: (from, to) => {
				calls.push(`cp:${from}->${to}`);
			},
			rmSync: (path, opts) => {
				calls.push(`rm:${path}:${JSON.stringify(opts)}`);
			},
		});
		expect(calls).toEqual([
			`rm:${target}:{"recursive":true,"force":true}`,
			`cp:${pkgDir}->${target}`,
			`rm:${pkgDir}:{"recursive":true,"force":true}`,
		]);
		rmSync(rootDir, { recursive: true, force: true });
	});
});

describe("bundled app compile cache", () => {
	it("points Node at a portable cache inside the app", () => {
		expect(compileCacheEnv("/stage/app")).toEqual({
			NODE_COMPILE_CACHE: join("/stage/app", COMPILE_CACHE_DIR),
			NODE_COMPILE_CACHE_PORTABLE: "1",
		});
	});

	it("keys the cache to the user the release image runs as", () => {
		expect(
			compileCacheForUser("v24.22.2-x64-964aae3f-0", 0, RELEASE_IMAGE_UID),
		).toBe("v24.22.2-x64-964aae3f-1000");
		expect(compileCacheForUser("v24.22.2-x64-964aae3f-1001", 1001, 1000)).toBe(
			"v24.22.2-x64-964aae3f-1000",
		);
		expect(compileCacheForUser("v24.22.2-x64-964aae3f-10", 0, 1000)).toBe(
			"v24.22.2-x64-964aae3f-10",
		);
	});

	it("is enabled in every image that ships a bundled app", () => {
		expect(
			readFileSync(
				join(root, "deploy", "release", "images", "hobo-mcp", "Dockerfile"),
				"utf8",
			),
		).toMatch(/^FROM \$\{HOBO_CLI_CANDIDATE\}$/m);
		for (const image of [
			"hobo-cli",
			"hobo-codegen",
			"hobo-ci-serve",
			"hobo-fleet-authority",
			"hobo-fleet-witness",
		])
			expect(
				readFileSync(
					join(root, "deploy", "release", "images", image, "Dockerfile"),
					"utf8",
				),
			).toMatch(
				new RegExp(
					`^ENV NODE_COMPILE_CACHE=\\S+/${COMPILE_CACHE_DIR.replace(".", "\\.")} NODE_COMPILE_CACHE_PORTABLE=1$`,
					"m",
				),
			);
	});
});

describe("dropPackageFiles", () => {
	it("drops staged package files and the bin links that pointed at them", () => {
		const app = mkdtempSync(join(tmpdir(), "hobo-drop-"));
		const store = join(app, "node_modules", ".pnpm");
		const tool = join(store, "tool@1.0.0", "node_modules", "tool");
		const nested = join(
			store,
			"@scope+inner@1.0.0",
			"node_modules",
			"@scope",
			"inner",
		);
		mkdirSync(join(tool, "bin"), { recursive: true });
		mkdirSync(join(nested, "lib"), { recursive: true });
		writeFileSync(join(tool, "bin", "tool"), "binary\n");
		writeFileSync(join(tool, "index.js"), "export {};\n");
		writeFileSync(join(nested, "lib", "big.js"), "export {};\n");
		symlinkSync(
			join(".pnpm", "tool@1.0.0", "node_modules", "tool"),
			join(app, "node_modules", "tool"),
		);
		mkdirSync(join(app, "node_modules", ".bin"));
		symlinkSync(
			join("..", "tool", "bin", "tool"),
			join(app, "node_modules", ".bin", "tool"),
		);
		symlinkSync(
			join("..", "tool", "index.js"),
			join(app, "node_modules", ".bin", "tool-js"),
		);
		dropPackageFiles(app, ["tool/bin/tool", "@scope/inner/lib"]);
		expect(existsSync(join(tool, "bin", "tool"))).toBe(false);
		expect(existsSync(join(nested, "lib"))).toBe(false);
		expect(existsSync(join(app, "node_modules", ".bin", "tool"))).toBe(false);
		expect(existsSync(join(app, "node_modules", ".bin", "tool-js"))).toBe(true);
		expect(() => dropPackageFiles(app, ["tool/bin/tool"])).toThrow(
			/release drop path is not staged: tool\/bin\/tool/u,
		);
		rmSync(app, { recursive: true, force: true });
	});
});

describe("stubPackages", () => {
	it("replaces a staged package with a module that throws when used", () => {
		const app = mkdtempSync(join(tmpdir(), "hobo-stub-"));
		const pkg = join(
			app,
			"node_modules",
			".pnpm",
			"big@2.0.0",
			"node_modules",
			"big",
		);
		mkdirSync(join(pkg, "lib"), { recursive: true });
		writeFileSync(
			join(pkg, "package.json"),
			'{"name":"big","version":"2.0.0"}',
		);
		writeFileSync(join(pkg, "lib", "big.js"), "module.exports = 1;\n");
		mkdirSync(join(app, "node_modules", ".bin"));
		symlinkSync(
			join("..", ".pnpm", "big@2.0.0", "node_modules", "big", "lib", "big.js"),
			join(app, "node_modules", ".bin", "big"),
		);
		stubPackages(app, ["big"]);
		expect(existsSync(join(pkg, "lib"))).toBe(false);
		expect(existsSync(join(app, "node_modules", ".bin", "big"))).toBe(false);
		const stub = createRequire(join(app, "index.js"))(join(pkg, "index.cjs"));
		expect(stub.__esModule).toBeUndefined();
		expect(() => stub.transpile).toThrow(/big is not shipped in this image/u);
		expect(() => stubPackages(app, ["absent"])).toThrow(
			/release stub package is not staged: absent/u,
		);
		rmSync(app, { recursive: true, force: true });
	});
});
