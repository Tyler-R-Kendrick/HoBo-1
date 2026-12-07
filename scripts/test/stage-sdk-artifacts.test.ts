import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { bundleConnectivitySdk } from "../release/bundle-connectivity-sdk.mts";
import { loadNpmScopeMap } from "../release/npm-publish-scope.mts";
import {
	findPackageDir,
	orderedSdkTarballPaths,
	prepareSdkPackageManifest,
	releaseSdkTurboBuildArgv,
	runBoundedSdkTasks,
	runCliSdkBundleSync,
	SDK_PACKAGES,
	sdkPackageWorkerLimit,
	stageSdkArtifactsDir,
	verifyStagedSdkArtifacts,
} from "../release/stage-sdk-artifacts.mts";

describe("stage-sdk-artifacts", () => {
	it("packs starter gitignore templates", { timeout: 60_000 }, () => {
		const cache = mkdtempSync(join(tmpdir(), "hobo-patterns-pack-cache-"));
		try {
			const result = spawnSync(
				"npm",
				[
					"pack",
					"--dry-run",
					"--json",
					"--ignore-scripts",
					"--offline",
					"--no-workspaces",
					"--cache",
					cache,
				],
				{
					cwd: findPackageDir("@hobo/patterns"),
					encoding: "utf8",
					timeout: 45_000,
				},
			);
			expect(
				result.error,
				result.error instanceof Error
					? result.error.message
					: String(result.stderr),
			).toBeUndefined();
			expect(result.status, result.stderr).toBe(0);
			const files = JSON.parse(result.stdout)[0].files.map(
				(file: { path: string }) => file.path,
			);
			for (const starter of ["agent", "api", "fullstack", "todo"])
				expect(files).toContain(
					`patterns/starter/cli/${starter}/project/.gitignore.tpl`,
				);
		} finally {
			rmSync(cache, { recursive: true, force: true });
		}
	});
	it("orders each staged runtime workspace dependency before its consumer", () => {
		const map = loadNpmScopeMap();
		const names: readonly string[] = SDK_PACKAGES;
		const stagedNames = names.map((name) => map.packages[name]);
		for (const [index, name] of names.entries()) {
			const manifest = JSON.parse(
				readFileSync(join(findPackageDir(name), "package.json"), "utf8"),
			);
			const staged = prepareSdkPackageManifest(manifest, map, "1.0.0");
			expect(manifest.name).toBe(name);
			expect(manifest.private).not.toBe(true);
			expect(staged.name).toBe(stagedNames[index]);
			for (const field of [
				"dependencies",
				"optionalDependencies",
				"peerDependencies",
			] as const) {
				for (const [dependency, range] of Object.entries(staged[field] ?? {})) {
					expect(dependency.startsWith("@hobo/")).toBe(false);
					if (!dependency.startsWith("@hobo-labs/")) continue;
					expect(range).toBe("1.0.0");
					expect(stagedNames.indexOf(dependency)).toBeGreaterThanOrEqual(0);
					expect(stagedNames.indexOf(dependency)).toBeLessThan(index);
				}
			}
		}
	});

	it("keeps private Yard inventories and hosting adapters out of published dependencies", () => {
		const map = loadNpmScopeMap();
		const stage = (name: string) =>
			prepareSdkPackageManifest(
				JSON.parse(
					readFileSync(join(findPackageDir(name), "package.json"), "utf8"),
				),
				map,
				"1.0.0",
			);
		const station = stage("@hobo/stations");
		expect(station).toHaveProperty(
			["exports", "./yard", "default"],
			"./dist/yard.js",
		);
		expect(station.dependencies).not.toHaveProperty("@hobo/yards");
		expect(station.dependencies).not.toHaveProperty("@hobo/camps");
		expect(station.dependencies).not.toHaveProperty(
			"@hobo-labs/economics-broker",
		);
		expect(station.peerDependencies ?? {}).not.toHaveProperty("alchemy");
		const adapter = stage("@hobo/iac-alchemy");
		expect(adapter).toHaveProperty(["exports", "./yard"], {
			types: "./dist/yard.d.ts",
			default: "./dist/yard.js",
		});
		expect(adapter.dependencies).toHaveProperty(
			["@hobo-labs/stations"],
			"1.0.0",
		);
		const connectivity = stage("@hobo/fleet-connectivity");
		for (const provider of [
			"aws",
			"cloudflare",
			"lakebed",
			"netlify",
			"vercel",
		]) {
			expect(connectivity.dependencies).not.toHaveProperty(
				`@hobo/cloud-${provider}`,
			);
			expect(map.packages[`@hobo/cloud-${provider}`]).toBeUndefined();
		}
		expect(connectivity).toHaveProperty(
			["imports", "#cloud-netlify/traffic-routing", "default"],
			"./dist/ports/cloud-netlify/traffic-routing-offerings.js",
		);
	});

	it("bundles every connectivity port module from its provider's sources", () => {
		const root = mkdtempSync(join(tmpdir(), "hobo-connectivity-bundle-"));
		try {
			const builtPackageDir = (name: string) => {
				const source = join(findPackageDir(name), "src");
				const dist = join(root, "providers", name, "dist");
				mkdirSync(dist, { recursive: true });
				for (const file of readdirSync(source)) {
					if (!file.endsWith(".ts") || file.endsWith(".d.ts")) continue;
					const stem = file.slice(0, -".ts".length);
					const text = readFileSync(join(source, file), "utf8");
					writeFileSync(join(dist, `${stem}.js`), text);
					writeFileSync(join(dist, `${stem}.d.ts`), text);
				}
				return join(root, "providers", name);
			};
			const staged = join(root, "staged");
			bundleConnectivitySdk(staged, builtPackageDir);
			const ports = join(staged, "dist", "ports");
			for (const port of readdirSync(ports)) {
				const directory = join(ports, port);
				for (const file of readdirSync(directory)) {
					if (!file.endsWith(".js")) continue;
					const text = readFileSync(join(directory, file), "utf8");
					for (const match of text.matchAll(
						/^(?:import|export)\s+(?!type\b)[^;]*?from\s+"(?<specifier>\.\/[^"]+)"/gm,
					)) {
						const specifier = String(match.groups?.specifier);
						expect(
							existsSync(join(directory, specifier)),
							`${port}/${file} imports ${specifier}`,
						).toBe(true);
					}
				}
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("shares Broker delivery parsing with the Station without a Broker dependency", async () => {
		const station = JSON.parse(
			readFileSync(
				join(findPackageDir("@hobo/stations"), "package.json"),
				"utf8",
			),
		);
		expect(station.dependencies).not.toHaveProperty("@hobo/economics-broker");
		const kernel = await import(
			pathToFileURL(join(findPackageDir("@hobo/core"), "dist", "index.js")).href
		);
		const broker = await import(
			pathToFileURL(
				join(findPackageDir("@hobo/economics-broker"), "dist", "index.js"),
			).href
		);
		type DeliveryPolicyInput = {
			readonly [field: string]: string | boolean | { readonly target: string };
		};
		type ParsedDeliveryPolicy = { readonly reconcilerMode: string };
		const outcome = (
			parse: (policy: DeliveryPolicyInput) => ParsedDeliveryPolicy,
			policy: DeliveryPolicyInput,
		) => {
			try {
				return { policy: parse(policy) };
			} catch (error) {
				return {
					code: error instanceof Error && "code" in error ? error.code : error,
				};
			}
		};
		for (const policy of [
			{ reconcilerMode: "conductor" },
			{ reconcilerMode: "agent", syncMode: "auto", prune: true },
			{ reconcilerMode: "publisher", publisher: { target: "flux" } },
			{ reconcilerMode: "agent", engine: "argo" },
			{ reconcilerMode: "publisher" },
		])
			expect(outcome(kernel.parseDeliveryPolicy, policy)).toEqual(
				outcome(broker.parseDeliveryPolicy, policy),
			);
	});

	it("stages the financial dependency graph in dependency order", () => {
		const root = join(import.meta.dirname, "..", "..");
		const map = loadNpmScopeMap();
		const names: readonly string[] = SDK_PACKAGES;
		for (const directory of [
			"packages/economics/pricing",
			"packages/fleet/core",
			"packages/economics/backend-routing",
			"packages/data/core",
			"packages/providers/policy/cedar",
			"packages/providers/policy/opa",
			"packages/economics/broker",
			"packages/economics/dispatcher",
		]) {
			const manifest = JSON.parse(
				readFileSync(join(root, directory, "package.json"), "utf8"),
			);
			const index = names.indexOf(manifest.name);
			expect(index).toBeGreaterThanOrEqual(0);
			expect(manifest.private).not.toBe(true);
			expect(manifest.files).toContain("LICENSE");
			expect(readFileSync(join(root, directory, "LICENSE"), "utf8")).toContain(
				"MIT License",
			);
			const staged = prepareSdkPackageManifest(manifest, map, "1.0.0");
			for (const dependency of Object.keys(manifest.dependencies ?? {})) {
				if (!dependency.startsWith("@hobo/")) continue;
				expect(staged.dependencies?.[map.packages[dependency] ?? ""]).toBe(
					"1.0.0",
				);
				expect(staged.dependencies?.[dependency]).toBeUndefined();
				expect(names.indexOf(dependency)).toBeGreaterThanOrEqual(0);
				expect(names.indexOf(dependency)).toBeLessThan(index);
			}
		}
	});

	it("stages the Alchemy and Rivet SDK packages with public dependencies", () => {
		const root = join(import.meta.dirname, "..", "..");
		const map = loadNpmScopeMap();
		for (const [name, directory, published] of [
			["@hobo/data-sqlite", "packages/data/sqlite", "@hobo-labs/data-sqlite"],
			[
				"@hobo/runtime-rivet",
				"packages/providers/runtime/rivet",
				"@hobo-labs/runtime-rivet",
			],
			[
				"@hobo/iac-alchemy",
				"packages/providers/iac/alchemy",
				"@hobo-labs/iac-alchemy",
			],
			[
				"@hobo/iac-alchemy-rivet",
				"packages/providers/iac/alchemy-rivet",
				"@hobo-labs/iac-alchemy-rivet",
			],
		] as const) {
			const manifest = JSON.parse(
				readFileSync(join(root, directory, "package.json"), "utf8"),
			);
			expect(manifest.name).toBe(name);
			expect(manifest.private).not.toBe(true);
			expect(manifest.files).toContain("LICENSE");
			expect(readFileSync(join(root, directory, "LICENSE"), "utf8")).toContain(
				"MIT License",
			);
			expect(SDK_PACKAGES).toContain(name);
			const staged = prepareSdkPackageManifest(manifest, map, "1.0.0");
			expect(staged.name).toBe(published);
			for (const dependency of Object.keys(manifest.dependencies ?? {}))
				if (dependency.startsWith("@hobo/")) {
					const owner =
						name === "@hobo/iac-alchemy" && dependency === "@hobo/yards"
							? "@hobo/stations"
							: dependency;
					expect(map.packages[owner]).toBeDefined();
					expect(staged.dependencies?.[map.packages[owner] ?? ""]).toBe(
						"1.0.0",
					);
					expect(staged.dependencies?.[dependency]).toBeUndefined();
				}
		}
	});

	it("rewrites package imports before the pack worker runs", () => {
		const dir = mkdtempSync(join(tmpdir(), "hobo-sdk-pack-scope-"));
		try {
			const bin = join(dir, "bin");
			const pkg = join(dir, "pkg");
			const out = join(dir, "out");
			mkdirSync(bin);
			mkdirSync(join(pkg, "dist"), { recursive: true });
			mkdirSync(join(out, ".staging"), { recursive: true });
			writeFileSync(
				join(pkg, "package.json"),
				'{"name":"fixture","version":"1.0.0"}',
			);
			writeFileSync(join(pkg, "dist", "index.js"), 'import "@hobo/core";');
			writeFileSync(
				join(bin, "npm"),
				'#!/bin/sh\ngrep -q "@hobo-labs/core" dist/index.js || exit 8\nprintf content > "$3/fixture.tgz"\nprintf \'[{"filename":"fixture.tgz"}]\'\n',
			);
			chmodSync(join(bin, "npm"), 0o755);
			const staged = [
				{
					workspaceName: "@hobo/core",
					pkgDir: pkg,
					staged: { name: "fixture", version: "1.0.0" },
				},
			];
			const result = spawnSync(
				process.execPath,
				[
					"--experimental-strip-types",
					"--no-warnings",
					join(import.meta.dirname, "../release/stage-sdk-artifacts.mts"),
					"--pack-all",
					out,
					JSON.stringify(staged),
				],
				{
					env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` },
					encoding: "utf8",
				},
			);
			expect(result.status, result.stderr).toBe(0);
			expect(existsSync(join(out, "fixture.tgz"))).toBe(true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
	it("runs package lifecycle scripts serially", () => {
		expect(sdkPackageWorkerLimit([{ scripts: { build: "build" } }, {}])).toBe(
			4,
		);
		for (const hook of [
			"prepack",
			"prepare",
			"postpack",
			"preprepare",
			"postprepare",
		])
			expect(sdkPackageWorkerLimit([{ scripts: { [hook]: "run" } }])).toBe(1);
	});

	it("preserves input order while running tasks in parallel", async () => {
		const starts: number[] = [];
		const result = await runBoundedSdkTasks(4, 2, async (index) => {
			starts.push(index);
			await new Promise((resolve) => setTimeout(resolve, index === 0 ? 10 : 1));
			return index * 2;
		});
		expect(starts.slice(0, 2)).toEqual([0, 1]);
		expect(result).toEqual([0, 2, 4, 6]);
	});

	it("drains active workers and stops scheduling after failure", async () => {
		const started: number[] = [];
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let drained = false;
		const result = runBoundedSdkTasks(5, 2, async (index) => {
			started.push(index);
			if (index === 0) throw new Error("pack failed");
			await gate;
			drained = true;
			return index;
		});
		await new Promise((resolve) => setImmediate(resolve));
		expect(started).toEqual([0, 1]);
		release();
		await expect(result).rejects.toThrow("pack failed");
		expect(drained).toBe(true);
	});

	it("rejects duplicate worker tarball names before publishing either", () => {
		const dir = mkdtempSync(join(tmpdir(), "hobo-sdk-pack-collision-"));
		try {
			const bin = join(dir, "bin");
			const pkg = join(dir, "pkg");
			const out = join(dir, "out");
			mkdirSync(bin);
			mkdirSync(pkg);
			mkdirSync(join(pkg, "dist"));
			mkdirSync(join(out, ".staging"), { recursive: true });
			writeFileSync(
				join(pkg, "package.json"),
				'{"name":"fixture","version":"1.0.0"}',
			);
			writeFileSync(
				join(bin, "npm"),
				'#!/bin/sh\nprintf content > "$3/fixture.tgz"\nprintf \'[{"filename":"fixture.tgz"}]\'\n',
			);
			chmodSync(join(bin, "npm"), 0o755);
			const staged = ["@hobo/core", "@hobo/policy"].map((workspaceName) => ({
				workspaceName,
				pkgDir: pkg,
				staged: { name: "fixture", version: "1.0.0" },
			}));
			const result = spawnSync(
				process.execPath,
				[
					"--experimental-strip-types",
					"--no-warnings",
					join(import.meta.dirname, "../release/stage-sdk-artifacts.mts"),
					"--pack-all",
					out,
					JSON.stringify(staged),
				],
				{
					env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` },
					encoding: "utf8",
				},
			);
			expect(result.status).not.toBe(0);
			expect(result.stderr).toContain("duplicate tarball names");
			expect(existsSync(join(out, "fixture.tgz"))).toBe(false);
			expect(existsSync(join(out, ".staging", "results.json"))).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("fails closed when an npm pack worker fails", () => {
		const dir = mkdtempSync(join(tmpdir(), "hobo-sdk-pack-failure-"));
		try {
			const bin = join(dir, "bin");
			const pkg = join(dir, "pkg");
			const out = join(dir, "out");
			mkdirSync(bin);
			mkdirSync(pkg);
			mkdirSync(join(pkg, "dist"));
			mkdirSync(join(out, ".staging"), { recursive: true });
			writeFileSync(
				join(pkg, "package.json"),
				'{"name":"fixture","version":"1.0.0"}',
			);
			writeFileSync(join(bin, "npm"), "#!/bin/sh\nexit 7\n");
			chmodSync(join(bin, "npm"), 0o755);
			const staged = [
				{
					workspaceName: "@hobo/core",
					pkgDir: pkg,
					staged: { name: "fixture", version: "1.0.0" },
				},
			];
			const result = spawnSync(
				process.execPath,
				[
					"--experimental-strip-types",
					"--no-warnings",
					join(import.meta.dirname, "../release/stage-sdk-artifacts.mts"),
					"--pack-all",
					out,
					JSON.stringify(staged),
				],
				{
					env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` },
					encoding: "utf8",
				},
			);
			expect(result.status).not.toBe(0);
			expect(result.stderr).toContain("SDK package staging failed");
			expect(existsSync(join(out, "MANIFEST.json"))).toBe(false);
			expect(existsSync(join(out, ".staging", "results.json"))).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("invalidates a prior manifest when preflight fails", () => {
		const outDir = mkdtempSync(join(tmpdir(), "hobo-sdk-preflight-fail-"));
		const original = process.env.HOBO_RELEASE_SEMVER;
		try {
			writeFileSync(join(outDir, "MANIFEST.json"), "{}");
			process.env.HOBO_RELEASE_SEMVER = "not-a-semver";
			expect(() => stageSdkArtifactsDir(outDir)).toThrow();
			expect(existsSync(join(outDir, "MANIFEST.json"))).toBe(false);
		} finally {
			if (original === undefined) delete process.env.HOBO_RELEASE_SEMVER;
			else process.env.HOBO_RELEASE_SEMVER = original;
			rmSync(outDir, { recursive: true, force: true });
		}
	});

	it("removes the manifest when the actual acceptance verifier rejects it", () => {
		const outDir = mkdtempSync(join(tmpdir(), "hobo-sdk-verification-fail-"));
		try {
			writeFileSync(join(outDir, "MANIFEST.json"), "{}");
			expect(() => verifyStagedSdkArtifacts(outDir)).toThrow(
				/SDK artifact verification failed/,
			);
			expect(existsSync(join(outDir, "MANIFEST.json"))).toBe(false);
		} finally {
			rmSync(outDir, { recursive: true, force: true });
		}
	});

	it("orders tarballs using MANIFEST pack order (core before bindles)", () => {
		const map = loadNpmScopeMap();
		const outDir = mkdtempSync(join(tmpdir(), "hobo-sdk-order-"));
		try {
			const packages = SDK_PACKAGES.map((workspace) => {
				const file = `${map.packages[workspace]!.replace("@", "").replace("/", "-")}-0.0.0-alpha.2.tgz`;
				writeFileSync(join(outDir, file), "fake", "utf8");
				return {
					workspace,
					public: map.packages[workspace]!,
					file,
				};
			});
			writeFileSync(
				join(outDir, "MANIFEST.json"),
				JSON.stringify({ version: "0.0.0-alpha.2", packages }),
			);
			const paths = orderedSdkTarballPaths(outDir);
			expect(paths.map((p) => p.split("/").pop())).toEqual(
				packages.map((p) => p.file),
			);
			const coreIdx = packages.findIndex((p) => p.workspace === "@hobo/core");
			const bindlesIdx = packages.findIndex(
				(p) => p.workspace === "@hobo/bindles",
			);
			expect(coreIdx).toBeLessThan(bindlesIdx);
		} finally {
			rmSync(outDir, { recursive: true, force: true });
		}
	});

	it("passes HOBO_TURBO_CONCURRENCY through the SDK allowlist turbo build", () => {
		expect(releaseSdkTurboBuildArgv({ HOBO_TURBO_CONCURRENCY: "1" })).toContain(
			"--concurrency=1",
		);
		const unset = { ...process.env, HOBO_TURBO_CONCURRENCY: undefined };
		expect(releaseSdkTurboBuildArgv(unset)).toContain("--concurrency=100%");
	});

	it("includes @hobo/policy in the SDK allowlist before contracts", () => {
		expect(SDK_PACKAGES.indexOf("@hobo/policy")).toBeGreaterThan(
			SDK_PACKAGES.indexOf("@hobo/core"),
		);
		expect(SDK_PACKAGES.indexOf("@hobo/policy")).toBeLessThan(
			SDK_PACKAGES.indexOf("@hobo/contracts"),
		);
	});
	it("prepares only the explicit bundled dependencies and rejects unknown workspace packages", () => {
		const fullMap = loadNpmScopeMap();
		const map = {
			...fullMap,
			packages: Object.fromEntries(
				SDK_PACKAGES.map((name) => [name, fullMap.packages[name]!]),
			),
		};
		const runtime = JSON.parse(
			readFileSync(join("packages/runtime/core/package.json"), "utf8"),
		);
		const sqlite = JSON.parse(
			readFileSync(
				join("packages/data/eventstore-sqlite/package.json"),
				"utf8",
			),
		);
		const stagedRuntime = prepareSdkPackageManifest(
			runtime,
			map,
			"0.0.0-proof.1",
		);
		const stagedSqlite = prepareSdkPackageManifest(
			sqlite,
			map,
			"0.0.0-proof.1",
		);
		expect(
			stagedRuntime.dependencies?.["ts-autocode-grounding"],
		).toBeUndefined();
		expect(stagedRuntime.dependencies?.typescript).toBe("^5.9.3");
		expect(
			stagedSqlite.dependencies?.["@hobo/economics-backend-routing"],
		).toBeUndefined();
		expect(stagedSqlite.dependencies?.["@hobo-labs/core"]).toBe(
			"0.0.0-proof.1",
		);
		expect(stagedSqlite.dependencies?.["@hobo/core"]).toBeUndefined();
		const cli = JSON.parse(
			readFileSync(join("packages/core/commands/package.json"), "utf8"),
		);
		const stagedCli = prepareSdkPackageManifest(cli, map, "0.0.0-proof.1");
		expect(stagedCli.dependencies?.["@hobo-labs/core"]).toBe("0.0.0-proof.1");
		expect(stagedCli.dependencies?.["@hobo-labs/secrets-locators"]).toBe(
			"0.0.0-proof.1",
		);
		expect(stagedCli.dependencies?.["@hobo/core"]).toBeUndefined();
		expect(stagedCli.dependencies?.["@hobo/cd-core"]).toBeUndefined();
		expect(() =>
			prepareSdkPackageManifest(
				{
					...cli,
					dependencies: {
						...cli.dependencies,
						"@hobo/unpublished-proof": "workspace:*",
					},
				},
				map,
				"0.0.0-proof.1",
			),
		).toThrow(/unexpected direct dependencies/);
	});
	it("propagates CLI bundle subprocess failures", () => {
		const root = mkdtempSync(join(tmpdir(), "hobo-cli-runner-failure-"));
		try {
			expect(() => runCliSdkBundleSync(root, join(root, "out"))).toThrow(
				/CLI SDK bundle failed/,
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
