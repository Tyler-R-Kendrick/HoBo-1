import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { distributionNames, distributions } from "../release/distributions.mts";
import { loadNpmScopeMap } from "../release/npm-publish-scope.mts";
import {
	findPackageDir,
	orderedSdkTarballPaths,
	releaseSdkTurboBuildArgv,
	runBoundedSdkTasks,
	SDK_PACKAGES,
	sdkReleaseVersion,
	stageSdkArtifactsDir,
	verifyStagedSdkArtifacts,
} from "../release/stage-sdk-artifacts.mts";

describe("stage-sdk-artifacts", () => {
	it("uses an installable npm version for local stages and preserves release versions", () => {
		expect(sdkReleaseVersion({})).toBe("0.0.0-dev");
		expect(sdkReleaseVersion({ HOBO_RELEASE_VERSION: "pr-123" })).toBe(
			"0.0.0-pr.123",
		);
		expect(sdkReleaseVersion({ HOBO_RELEASE_SEMVER: "1.2.3" })).toBe("1.2.3");
	});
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

	it("rejects duplicate tarballs in a batch larger than the Linux argument limit before publishing either", () => {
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
				'#!/bin/sh\nprintf content > "$4/fixture.tgz"\nprintf \'[{"filename":"fixture.tgz"}]\'\n',
			);
			chmodSync(join(bin, "npm"), 0o755);
			const staged = ["@hobo/core", "@hobo/policy"].map((workspaceName) => ({
				workspaceName,
				pkgDir: pkg,
				staged: {
					name: "fixture",
					version: "1.0.0",
					description: "x".repeat(65536),
				},
			}));
			const result = spawnSync(
				process.execPath,
				[
					"--experimental-strip-types",
					"--no-warnings",
					join(import.meta.dirname, "../release/stage-sdk-artifacts.mts"),
					"--pack-all",
					out,
				],
				{
					input: JSON.stringify(staged),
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
				],
				{
					input: JSON.stringify(staged),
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
			const packages = distributionNames.map((workspace) => {
				const publicName = map.packages[workspace];
				if (!publicName) throw new Error(`no public npm name for ${workspace}`);
				const file = `${publicName.replace("@", "").replace("/", "-")}-0.0.0-alpha.2.tgz`;
				writeFileSync(join(outDir, file), "fake", "utf8");
				return {
					workspace,
					public: publicName,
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
	it("ships one ordered, versioned package per app and facade", () => {
		const scope = loadNpmScopeMap();
		expect(Object.keys(scope.packages)).toEqual(distributionNames);
		expect(distributions.map((d) => d.name)).toEqual([
			"core",
			"sdk",
			"engine",
			"platform-sdk",
			"cli",
			"ci",
			"cd",
			"relay",
			"mcp",
		]);
		for (const d of distributions) {
			expect(scope.packages[d.workspace]).toBe("@hobo-labs/" + d.name);
			expect(d.entries["."]).toBe(d.workspace);
		}
	});
	it("maps each library export to a matching source directory and build output", () => {
		for (const name of ["core", "sdk", "platform-sdk", "engine"]) {
			const root = join(import.meta.dirname, "../../packages", name);
			const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
			expect(pkg.name).toBe("@hobo-labs/" + name);
			expect(pkg.private).toBe(true);
			for (const sub of Object.keys(pkg.exports)) {
				if (sub === "./package.json") continue;
				const entry = join(sub, "index");
				expect(existsSync(join(root, entry + ".ts")), name + "/" + entry).toBe(
					true,
				);
				const expected = {
					types: "./dist/" + entry + ".d.ts",
					default: "./dist/" + entry + ".js",
				};
				if (name === "platform-sdk" && sub === ".") {
					expect(existsSync(join(root, "browser.ts"))).toBe(true);
					const browser = {
						types: "./dist/browser.d.ts",
						default: "./dist/browser.js",
					};
					expect(pkg.exports[sub]).toEqual({ browser, ...expected });
				} else expect(pkg.exports[sub]).toEqual(expected);
			}
		}
	});
	it("separates framework adapters, execution runtimes, and policy implementations", () => {
		const [core, sdk, engine, platform] = distributions;
		expect(core.entries).not.toHaveProperty("./adapters/hono");
		for (const name of ["hono", "react", "wasp", "convex"]) {
			expect(Object.keys(sdk.entries)).toContain("./adapters/" + name);
			expect(Object.keys(sdk.entries)).not.toContain("./" + name);
		}
		for (const name of ["local", "wasm", "kubernetes", "oci", "rivet"])
			expect(Object.keys(platform.entries)).toContain("./runtimes/" + name);
		expect(engine.entries["./policy/opa"]).toBe("@hobo/policy-opa");
		expect(engine.entries["./policy/cedar"]).toBe("@hobo/policy-cedar");
		expect(engine.entries["./calculator"]).toBe("@hobo/economics-calculator");
		expect(engine.entries["./pricing"]).toBe("@hobo/economics-pricing");
	});
});
