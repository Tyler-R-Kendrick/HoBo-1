import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { z } from "zod";
import { distributionNames } from "../release/distributions.mts";
import { loadNpmScopeMap } from "../release/npm-publish-scope.mts";

import {
	assertCompleteSdkManifest,
	checkDependencyProtocols,
	packOfflineDependency,
	registry,
	verifyCliProvenance,
	verifyCliSdkArtifacts,
} from "../release/verify-cli-sdk-artifacts.mts";

test("rejects missing CLI and unsafe artifact names before installation", async () => {
	const root = await mkdtemp(join(tmpdir(), "hobo-cli-verify-"));
	try {
		await writeFile(
			join(root, "MANIFEST.json"),
			JSON.stringify({ version: "1.0.0", packages: [] }),
		);
		await assert.rejects(
			verifyCliSdkArtifacts(root, root),
			/ordered SDK allowlist/,
		);
		await writeFile(
			join(root, "MANIFEST.json"),
			JSON.stringify({
				version: "1.0.0",
				packages: [
					{
						workspace: "@hobo/bindles",
						public: "@hobo-labs/sdk",
						file: "../bad.tgz",
					},
				],
			}),
		);
		await assert.rejects(
			verifyCliSdkArtifacts(root, root),
			/Unsafe SDK artifact name/,
		);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("rejects archive asset bytes that differ from the source", async () => {
	const root = await mkdtemp(join(tmpdir(), "hobo-cli-verify-"));
	try {
		const workspace = join(root, "workspace");
		const source = join(workspace, "packages/internal/core/patterns");
		const packageDir = join(root, "candidate");
		const stage = join(root, "stage");
		for (const name of ["patterns", "atoms", "vocabulary"])
			await mkdir(join(source, name), { recursive: true });
		await mkdir(
			join(packageDir, "dist/packages/internal/core/patterns/patterns"),
			{
				recursive: true,
			},
		);
		await mkdir(stage);
		await writeFile(join(source, "patterns", "data.txt"), "original");
		await writeFile(
			join(
				packageDir,
				"dist/packages/internal/core/patterns/patterns",
				"data.txt",
			),
			"tampered",
		);
		await writeFile(
			join(packageDir, "package.json"),
			JSON.stringify({
				name: "@hobo-labs/sdk",
				version: "1.0.0",
				files: ["dist", "BUNDLE-PROVENANCE.json"],
			}),
		);
		await writeFile(
			join(packageDir, "BUNDLE-PROVENANCE.json"),
			JSON.stringify({
				assets: {
					"patterns/data.txt": createHash("sha256")
						.update("original")
						.digest("hex"),
				},
			}),
		);
		const packed = JSON.parse(
			execFileSync(
				"npm",
				[
					"pack",
					"--json",
					"--ignore-scripts",
					"--offline",
					"--pack-destination",
					stage,
				],
				{ cwd: packageDir, encoding: "utf8" },
			),
		);
		await writeFile(
			join(stage, "MANIFEST.json"),
			JSON.stringify({
				version: "1.0.0",
				packages: [
					{
						workspace: "@hobo/bindles",
						public: "@hobo-labs/sdk",
						file: packed[0].filename,
					},
				],
			}),
		);
		await assert.rejects(
			verifyCliSdkArtifacts(stage, workspace),
			/archive asset bytes differ/,
		);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("rejects remote dependency transports but accepts registry aliases", () => {
	for (const spec of [
		"https://bad.test/a.tgz",
		"git+https://bad.test/a",
		"ssh://bad.test/a",
		"npm:foo@https://bad.test/a.tgz",
		"file:../other",
	]) {
		assert.throws(
			() =>
				checkDependencyProtocols({
					name: "fixture",
					version: "1.0.0",
					dependencies: { dep: spec },
				}),
			/non-registry dependency/,
		);
	}
	assert.doesNotThrow(() =>
		checkDependencyProtocols({
			name: "fixture",
			version: "1.0.0",
			dependencies: { a: "^1.0.0 || ^2.0.0", b: "npm:@hobo-labs/core@1.0.0" },
		}),
	);
});

test("registry close waits for packing after a client disconnects", async () => {
	let started: () => void = () => {};
	let release: () => void = () => {};
	const packing = new Promise<void>((resolve) => {
		started = resolve;
	});
	const finish = new Promise<void>((resolve) => {
		release = resolve;
	});
	const index = new Map([
		[
			"fixture",
			new Map([
				[
					"1.0.0",
					{ manifest: { name: "fixture", version: "1.0.0" }, root: "/fixture" },
				],
			]),
		],
	]);
	const server = await registry(index, "/unused", "/unused", async () => {
		started();
		await finish;
		return Buffer.from("archive");
	});
	const controller = new AbortController();
	const request = fetch(`${server.url}fixture`, { signal: controller.signal });
	try {
		await packing;
		controller.abort();
		await assert.rejects(request);
		let closed = false;
		const closing = server.close().then(() => {
			closed = true;
		});
		await new Promise((resolve) => setTimeout(resolve, 25));
		assert.equal(closed, false);
		release();
		await closing;
		assert.equal(closed, true);
	} finally {
		release();
	}
});

test("registry close waits for remaining archives after one pack fails", async () => {
	let started: () => void = () => {};
	let release: () => void = () => {};
	const packing = new Promise<void>((resolve) => {
		started = resolve;
	});
	const finish = new Promise<void>((resolve) => {
		release = resolve;
	});
	const index = new Map([
		[
			"fixture",
			new Map([
				[
					"1.0.0",
					{ manifest: { name: "fixture", version: "1.0.0" }, root: "/bad" },
				],
				[
					"2.0.0",
					{ manifest: { name: "fixture", version: "2.0.0" }, root: "/slow" },
				],
			]),
		],
	]);
	const server = await registry(index, "/unused", "/unused", async (root) => {
		if (root === "/bad") {
			await packing;
			throw new Error("pack failed");
		}
		started();
		await finish;
		return Buffer.from("archive");
	});
	try {
		const response = await fetch(`${server.url}fixture`);
		assert.equal(response.status, 500);
		let closed = false;
		const closing = server.close().then(() => {
			closed = true;
		});
		await new Promise((resolve) => setTimeout(resolve, 25));
		assert.equal(closed, false);
		release();
		await closing;
		assert.equal(closed, true);
	} finally {
		release();
	}
});

test("registry closes an archive response when packing fails", async () => {
	const index = new Map([
		[
			"fixture",
			new Map([
				[
					"1.0.0",
					{ manifest: { name: "fixture", version: "1.0.0" }, root: "/bad" },
				],
			]),
		],
	]);
	const server = await registry(index, "/unused", "/unused", async () => {
		throw new Error("pack failed");
	});
	try {
		await assert.rejects(fetch(`${server.url}tar/fixture@1.0.0`));
	} finally {
		await server.close();
	}
});

test("prepares only required, unambiguous runtime dependencies once and shares the result", async () => {
	const entry = (name: string, version = "1.0.0") => ({
		manifest: { name, version },
		root: name,
	});
	const a = entry("a"),
		b = entry("b");
	const index: Parameters<typeof registry>[0] = new Map();
	index.set(
		"a",
		new Map([
			[
				"1.0.0",
				{
					...a,
					manifest: {
						...a.manifest,
						dependencies: { b: "*", optional: "*", multiple: "*" },
						optionalDependencies: { optional: "*" },
					},
				},
			],
		]),
	);
	index.set(
		"b",
		new Map([
			[
				"1.0.0",
				{ ...b, manifest: { ...b.manifest, dependencies: { a: "*" } } },
			],
		]),
	);
	index.set("optional", new Map([["1.0.0", entry("optional")]]));
	index.set(
		"multiple",
		new Map([
			["1.0.0", entry("multiple")],
			["2.0.0", entry("multiple", "2.0.0")],
		]),
	);
	const calls: string[] = [];
	const server = await registry(
		index,
		"/unused",
		"/unused",
		async (root) => {
			calls.push(root);
			return Buffer.from(root);
		},
		["a", "a"],
	);
	try {
		assert.deepEqual(calls, ["a", "b"]);
		const response = await fetch(`${server.url}tar/b@1.0.0`);
		assert.equal(await response.text(), "b");
		assert.deepEqual(calls, ["a", "b"]);
	} finally {
		await server.close();
	}
});

test("offline registry maps simultaneous versions to the same bytes as isolated npm packs", async () => {
	const root = await mkdtemp(join(tmpdir(), "hobo-batch-"));
	const cache = join(root, "cache");
	try {
		await mkdir(cache);
		const name = "@test/fixture";
		const versions = new Map<
			string,
			{ root: string; manifest: { name: string; version: string } }
		>();
		for (const version of ["1.0.0", "2.0.0"]) {
			const source = join(root, version);
			await mkdir(source);
			const manifest = { name, version };
			await writeFile(join(source, "package.json"), JSON.stringify(manifest));
			await writeFile(join(source, ".env.local"), "excluded");
			await writeFile(join(source, "index.js"), version);
			versions.set(version, { root: source, manifest });
		}
		const server = await registry(new Map([[name, versions]]), root, cache);
		try {
			const response = await fetch(server.url + encodeURIComponent(name));
			assert.equal(response.status, 200);
			const metadata = z
				.object({
					versions: z.record(
						z.string(),
						z.object({
							dist: z.object({ integrity: z.string(), tarball: z.string() }),
						}),
					),
				})
				.parse(await response.json());
			for (const [version, item] of versions) {
				const dist = metadata.versions[version]?.dist;
				assert.ok(dist);
				const bytes = Buffer.from(
					await (await fetch(dist.tarball)).arrayBuffer(),
				);
				assert.deepEqual(
					bytes,
					await packOfflineDependency(item.root, root, cache),
				);
				assert.equal(
					dist.integrity,
					`sha512-${createHash("sha512").update(bytes).digest("base64")}`,
				);
				assert.doesNotMatch(
					execFileSync("tar", ["-tzf", "-"], {
						input: bytes,
						encoding: "utf8",
					}),
					/[.]env/,
				);
			}
		} finally {
			await server.close();
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("offline dependency packing never runs package lifecycle scripts", async () => {
	const root = await mkdtemp(join(tmpdir(), "hobo-cli-pack-"));
	try {
		const source = join(root, "source");
		const packs = join(root, "packs");
		const cache = join(root, "cache");
		await mkdir(source);
		await mkdir(packs);
		await mkdir(cache);
		await writeFile(
			join(source, "package.json"),
			JSON.stringify({
				name: "unsafe-lifecycle-fixture",
				devEngines: { packageManager: { name: "pnpm", onFail: "error" } },
				version: "1.0.0",
				scripts: {
					prepare: "node -e \"throw new Error('lifecycle executed')\"",
				},
			}),
		);
		await writeFile(join(source, "index.js"), "export default 1;\n");
		const archive = await packOfflineDependency(source, packs, cache);
		assert.ok(archive.length > 0);
		const file = join(root, "package.tgz");
		await writeFile(file, archive);
		const packed = JSON.parse(
			execFileSync("tar", ["-xOzf", file, "package/package.json"], {
				encoding: "utf8",
			}),
		);
		assert.equal(packed.scripts, undefined);
		assert.equal(packed.devEngines, undefined);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("rejects a direct remote dependency in the staged CLI archive", async () => {
	const root = await mkdtemp(join(tmpdir(), "hobo-cli-verify-"));
	try {
		const packageDir = join(root, "candidate");
		const stage = join(root, "stage");
		await mkdir(packageDir);
		await mkdir(stage);
		await writeFile(
			join(packageDir, "package.json"),
			JSON.stringify({
				name: "@hobo-labs/sdk",
				version: "1.0.0",
				dependencies: { rogue: "https://bad.test/a.tgz" },
			}),
		);
		const packed = JSON.parse(
			execFileSync(
				"npm",
				[
					"pack",
					"--json",
					"--ignore-scripts",
					"--offline",
					"--pack-destination",
					stage,
				],
				{ cwd: packageDir, encoding: "utf8" },
			),
		);
		await writeFile(
			join(stage, "MANIFEST.json"),
			JSON.stringify({
				version: "1.0.0",
				packages: [
					{
						workspace: "@hobo/bindles",
						public: "@hobo-labs/sdk",
						file: packed[0].filename,
					},
				],
			}),
		);
		await assert.rejects(
			verifyCliSdkArtifacts(stage, root),
			/non-registry dependency/,
		);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("requires the complete SDK allowlist and public names before install", () => {
	const map = loadNpmScopeMap();
	const packages = distributionNames.map((workspace, i) => ({
		workspace,
		public: map.packages[workspace] ?? "",
		file: `package-${i}.tgz`,
	}));
	const [first, second] = packages;
	assert.ok(first && second, "SDK allowlist has at least two packages");
	assert.doesNotThrow(() =>
		assertCompleteSdkManifest({ version: "1.0.0", packages }),
	);
	assert.throws(
		() =>
			assertCompleteSdkManifest({
				version: "1.0.0",
				packages: packages.slice(0, -1),
			}),
		/complete ordered SDK allowlist/,
	);
	assert.throws(
		() =>
			assertCompleteSdkManifest({
				version: "1.0.0",
				packages: [...packages, first],
			}),
		/complete ordered SDK allowlist/,
	);
	assert.throws(
		() =>
			assertCompleteSdkManifest({
				version: "1.0.0",
				packages: packages.map((p, i) =>
					i === 0 ? { ...p, public: "@hobo-labs/wrong" } : p,
				),
			}),
		/public name mismatch/,
	);
	assert.throws(
		() =>
			assertCompleteSdkManifest({
				version: "1.0.0",
				packages: packages.map((p, i) =>
					i === 0 ? { ...p, file: second.file } : p,
				),
			}),
		/Duplicate SDK artifact filename/,
	);
});

test("rejects changed source, declarations, output, license and unrecorded dist files", async () => {
	const root = await mkdtemp(join(tmpdir(), "hobo-cli-provenance-"));
	const workspace = join(root, "workspace");
	const sibling = join(workspace, "external/ts-autocode");
	const packageRoot = join(workspace, "packages/internal/core/commands");
	const staged = join(root, "staged");
	const git = (cwd: string, args: string[]) =>
		execFileSync("git", ["-C", cwd, ...args], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		}).trim();
	const hash = (value: string) =>
		createHash("sha256").update(value).digest("hex");
	try {
		await mkdir(join(packageRoot, "dist"), { recursive: true });
		await mkdir(sibling, { recursive: true });
		await mkdir(join(staged, "dist"), { recursive: true });
		await writeFile(join(workspace, "LICENSE"), "license");
		await writeFile(
			join(packageRoot, "package.json"),
			JSON.stringify({ name: "@hobo/bindles", license: "MIT" }),
		);
		await writeFile(join(packageRoot, "input.ts"), "input");
		await writeFile(
			join(packageRoot, "dist/input.d.ts"),
			"declare const item: string;",
		);
		await writeFile(join(staged, "dist/index.js"), "export const item = 1;");
		await writeFile(join(staged, "LICENSE"), "license");
		git(workspace, ["init", "-q"]);
		git(workspace, ["add", "LICENSE", "packages"]);
		git(workspace, [
			"-c",
			"user.name=Test",
			"-c",
			"user.email=test@example.invalid",
			"commit",
			"-qm",
			"fixture",
		]);
		git(sibling, ["init", "-q"]);
		await writeFile(join(sibling, "fixture"), "fixture");
		git(sibling, ["add", "fixture"]);
		git(sibling, [
			"-c",
			"user.name=Test",
			"-c",
			"user.email=test@example.invalid",
			"commit",
			"-qm",
			"fixture",
		]);
		const provenance = {
			revisions: {
				hobo: git(workspace, ["rev-parse", "HEAD"]),
				tsAutocode: git(sibling, ["rev-parse", "HEAD"]),
			},
			packages: {
				"@hobo/bindles": {
					path: "packages/internal/core/commands",
					license: hash("license"),
				},
			},
			sourceHashes: {
				"packages/internal/core/commands/input.ts": hash("input"),
			},
			declarationPackages: {
				"@hobo/bindles": {
					path: "packages/internal/core/commands",
					license: hash("license"),
				},
			},
			declarationSources: {
				"packages/internal/core/commands/dist/input.d.ts": hash(
					"declare const item: string;",
				),
			},
			outputs: { "dist/index.js": hash("export const item = 1;") },
			assets: {},
		};
		await verifyCliProvenance(workspace, staged, provenance);
		await writeFile(join(packageRoot, "input.ts"), "changed");
		await assert.rejects(
			verifyCliProvenance(workspace, staged, provenance),
			/source hash mismatch/,
		);
		await writeFile(join(packageRoot, "input.ts"), "input");
		await writeFile(join(packageRoot, "dist/input.d.ts"), "changed");
		await assert.rejects(
			verifyCliProvenance(workspace, staged, provenance),
			/declaration hash mismatch/,
		);
		await writeFile(
			join(packageRoot, "dist/input.d.ts"),
			"declare const item: string;",
		);
		await writeFile(join(staged, "dist/index.js"), "changed");
		await assert.rejects(
			verifyCliProvenance(workspace, staged, provenance),
			/output hash mismatch/,
		);
		await writeFile(join(staged, "dist/index.js"), "export const item = 1;");
		await writeFile(join(staged, "dist/unrecorded.js"), "extra");
		await assert.rejects(
			verifyCliProvenance(workspace, staged, provenance),
			/dist files differ/,
		);
		await rm(join(staged, "dist/unrecorded.js"));
		await writeFile(join(workspace, "LICENSE"), "changed");
		await assert.rejects(
			verifyCliProvenance(workspace, staged, provenance),
			/license hash mismatch/,
		);
		await writeFile(join(workspace, "LICENSE"), "license");
		await writeFile(join(staged, "LICENSE"), "changed");
		await assert.rejects(
			verifyCliProvenance(workspace, staged, provenance),
			/packed license hash mismatch/,
		);
		await writeFile(join(staged, "LICENSE"), "license");
		await assert.rejects(
			verifyCliProvenance(workspace, staged, {
				...provenance,
				sourceHashes: {
					"packages/internal/core/commands/../../LICENSE": hash("license"),
				},
			}),
			/Unsafe CLI provenance path/,
		);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("offline repack isolates inherited npm credentials, configs and proxies", async () => {
	const root = await mkdtemp(join(tmpdir(), "hobo-cli-npm-env-"));
	const keys = [
		"PATH",
		"HOBO_TEST_SENTINEL",
		"NPM_CONFIG_USERCONFIG",
		"NPM_CONFIG_GLOBALCONFIG",
		"npm_config_registry",
		"HTTPS_PROXY",
	] as const;
	const prior = new Map(keys.map((key) => [key, process.env[key]]));
	try {
		const bin = join(root, "bin");
		const source = join(root, "source");
		const packs = join(root, "packs");
		const cache = join(root, "cache");
		await Promise.all([bin, source, packs, cache].map((dir) => mkdir(dir)));
		await writeFile(
			join(source, "package.json"),
			JSON.stringify({ name: "fixture", version: "1.0.0" }),
		);
		const fakeNpm = join(bin, "npm");
		await writeFile(
			fakeNpm,
			`#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
for (const key of ["HOME", "HOBO_TEST_SENTINEL", "NPM_CONFIG_USERCONFIG", "NPM_CONFIG_GLOBALCONFIG", "npm_config_registry", "HTTPS_PROXY"]) {
  if (Object.hasOwn(process.env, key)) process.exit(31);
}
const args = process.argv.slice(2);
const value = (key) => args[args.indexOf(key) + 1];
const user = value("--userconfig");
const global = value("--globalconfig");
if (!user || !global || user === global || fs.readFileSync(user, "utf8") !== "" || fs.readFileSync(global, "utf8") !== "" || !args.includes("--offline")) process.exit(32);
fs.writeFileSync(path.join(value("--pack-destination"), "fixture.tgz"), "archive");
process.stdout.write(JSON.stringify([{ id:"fixture@1.0.0",filename: "fixture.tgz" }]));
`,
		);
		await chmod(fakeNpm, 0o755);
		process.env.PATH = `${bin}:${prior.get("PATH") ?? ""}`;
		process.env.HOBO_TEST_SENTINEL = "must-not-reach-subprocess";
		process.env.NPM_CONFIG_USERCONFIG = join(root, "host-user.npmrc");
		process.env.NPM_CONFIG_GLOBALCONFIG = join(root, "host-global.npmrc");
		process.env.npm_config_registry = "https://registry.invalid";
		process.env.HTTPS_PROXY = "http://127.0.0.1:1";
		assert.equal(
			(await packOfflineDependency(source, packs, cache)).toString(),
			"archive",
		);
	} finally {
		for (const key of keys) {
			const value = prior.get(key);
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		await rm(root, { recursive: true, force: true });
	}
});
