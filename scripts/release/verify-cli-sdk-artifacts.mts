import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import {
	cp,
	lstat,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	realpath,
	rm,
	writeFile,
} from "node:fs/promises";
import {
	createServer,
	type IncomingMessage,
	type ServerResponse,
} from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { z } from "zod";
import { distributionNames } from "./distributions.mts";
import { loadNpmScopeMap } from "./npm-publish-scope.mts";

const exec = promisify(execFile);
const packageSchema = z.looseObject({
	name: z.string().min(1),
	version: z.string().min(1),
	dependencies: z.record(z.string(), z.string()).optional(),
	optionalDependencies: z.record(z.string(), z.string()).optional(),
	peerDependencies: z.record(z.string(), z.string()).optional(),
});
const artifactsSchema = z.object({
	version: z.string(),
	packages: z.array(
		z.object({ workspace: z.string(), public: z.string(), file: z.string() }),
	),
});
const provenanceSchema = z.looseObject({
	assets: z.record(z.string(), z.string()),
});
const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/u);
const packageProvenanceSchema = z.object({
	path: z.string(),
	license: sha256Schema,
});
const completeProvenanceSchema = provenanceSchema.extend({
	revisions: z.object({
		hobo: z.string().regex(/^[a-f0-9]{40}$/u),
		tsAutocode: z.string().regex(/^[a-f0-9]{40}$/u),
	}),
	packages: z.record(z.string(), packageProvenanceSchema),
	sourceHashes: z.record(z.string(), sha256Schema),
	outputs: z.record(z.string(), sha256Schema),
	declarationPackages: z.record(z.string(), packageProvenanceSchema),
	declarationSources: z.record(z.string(), sha256Schema),
});
type Artifacts = z.infer<typeof artifactsSchema>;
type CompleteProvenance = z.infer<typeof completeProvenanceSchema>;

export function assertCompleteSdkManifest(artifacts: Artifacts): void {
	const actual = artifacts.packages.map((entry) => entry.workspace);
	if (JSON.stringify(actual) !== JSON.stringify(distributionNames))
		throw new Error(
			"SDK artifact manifest does not contain the complete ordered SDK allowlist",
		);
	const map = loadNpmScopeMap();
	const files = new Set<string>();
	for (const entry of artifacts.packages) {
		if (map.packages[entry.workspace] !== entry.public)
			throw new Error(`SDK artifact public name mismatch: ${entry.workspace}`);
		if (files.has(entry.file))
			throw new Error("Duplicate SDK artifact filename");
		files.add(entry.file);
	}
}

async function safeExistingFile(root: string, path: string): Promise<string> {
	if (
		!path ||
		path.includes("\\") ||
		path.startsWith("/") ||
		path.split("/").some((part) => !part || part === "." || part === "..")
	)
		throw new Error("Unsafe CLI provenance path");
	const base = await realpath(root);
	const file = await realpath(resolve(base, path));
	if (!file.startsWith(`${base}${sep}`))
		throw new Error("CLI provenance path escapes its root");
	return file;
}

async function checkHashes(
	root: string,
	entries: Record<string, string>,
	label: string,
): Promise<void> {
	const paths = Object.keys(entries).sort();
	if (paths.length === 0) throw new Error(`CLI provenance has no ${label}`);
	for (let i = 0; i < paths.length; i += 16) {
		await Promise.all(
			paths.slice(i, i + 16).map(async (path) => {
				const file = await safeExistingFile(root, path);
				const actual = createHash("sha256")
					.update(await readFile(file))
					.digest("hex");
				if (actual !== entries[path])
					throw new Error(`CLI provenance ${label} hash mismatch: ${path}`);
			}),
		);
	}
}

async function checkPackageLicenses(
	workspace: string,
	packages: Record<string, z.infer<typeof packageProvenanceSchema>>,
): Promise<void> {
	if (Object.keys(packages).length === 0)
		throw new Error("CLI provenance has no package licenses");
	for (const [name, pkg] of Object.entries(packages)) {
		const manifestFile = await safeExistingFile(
			workspace,
			`${pkg.path}/package.json`,
		);
		const manifest = z
			.object({ name: z.string(), license: z.string() })
			.parse(JSON.parse(await readFile(manifestFile, "utf8")));
		if (manifest.name !== name || manifest.license !== "MIT")
			throw new Error(`CLI provenance package mismatch: ${name}`);
		let licensePath = `${pkg.path}/LICENSE`;
		try {
			await safeExistingFile(workspace, licensePath);
		} catch (error) {
			if (
				!(error instanceof Error) ||
				!("code" in error) ||
				error.code !== "ENOENT"
			)
				throw error;
			licensePath = pkg.path.startsWith("external/ts-autocode/")
				? "external/ts-autocode/LICENSE"
				: "LICENSE";
		}
		await checkHashes(workspace, { [licensePath]: pkg.license }, "license");
	}
}

export async function verifyCliProvenance(
	workspace: string,
	pkg: string,
	provenance: CompleteProvenance,
): Promise<void> {
	const [head, sibling] = await Promise.all([
		exec("git", ["-C", workspace, "rev-parse", "HEAD"]),
		exec("git", [
			"-C",
			join(workspace, "external/ts-autocode"),
			"rev-parse",
			"HEAD",
		]),
	]);
	if (
		head.stdout.trim() !== provenance.revisions.hobo ||
		sibling.stdout.trim() !== provenance.revisions.tsAutocode
	)
		throw new Error("CLI provenance revision mismatch");
	await checkPackageLicenses(workspace, provenance.packages);
	await checkPackageLicenses(workspace, provenance.declarationPackages);
	const licenses = new Set(
		[
			...Object.values(provenance.packages),
			...Object.values(provenance.declarationPackages),
		].map((entry) => entry.license),
	);
	const mainLicense = createHash("sha256")
		.update(await readFile(join(workspace, "LICENSE")))
		.digest("hex");
	for (const license of licenses)
		await checkHashes(
			pkg,
			{
				[license === mainLicense ? "LICENSE" : `licenses/${license}.txt`]:
					license,
			},
			"packed license",
		);
	for (const [paths, packages] of [
		[provenance.sourceHashes, provenance.packages],
		[provenance.declarationSources, provenance.declarationPackages],
	] as const) {
		const roots = Object.values(packages).map((entry) => `${entry.path}/`);
		for (const path of Object.keys(paths))
			if (!roots.some((root) => path.startsWith(root)))
				throw new Error("CLI provenance source is outside declared packages");
	}
	await checkHashes(workspace, provenance.sourceHashes, "source");
	await checkHashes(workspace, provenance.declarationSources, "declaration");
	const dist = (await filesUnder(join(pkg, "dist"))).map(
		(name) => `dist/${name.split(sep).join("/")}`,
	);
	const outputPaths = Object.keys(provenance.outputs).sort();
	if (JSON.stringify(dist.sort()) !== JSON.stringify(outputPaths))
		throw new Error("CLI archive dist files differ from recorded outputs");
	await checkHashes(pkg, provenance.outputs, "output");
}

export function isolatedProcessEnv(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {
		PATH: process.env.PATH ?? "",
		CI: "true",
	};
	for (const key of ["SystemRoot", "WINDIR", "COMSPEC", "PATHEXT"]) {
		const value = process.env[key];
		if (value !== undefined) env[key] = value;
	}
	return env;
}

type Package = z.infer<typeof packageSchema>;
type RegistryPackage = { manifest: Package; root?: string; archive?: Buffer };
type RegistryIndex = Map<string, Map<string, RegistryPackage>>;

const SDK_CONSUMER_INSTALL_TIMEOUT_MS = 600_000;

function addPackage(index: RegistryIndex, entry: RegistryPackage): void {
	const versions =
		index.get(entry.manifest.name) ?? new Map<string, RegistryPackage>();
	if (!versions.has(entry.manifest.version))
		versions.set(entry.manifest.version, entry);
	index.set(entry.manifest.name, versions);
}

async function manifestFromArchive(file: string): Promise<Package> {
	const result = await exec("tar", ["-xOzf", file, "package/package.json"], {
		maxBuffer: 32 * 1024 * 1024,
	});
	return packageSchema.parse(JSON.parse(result.stdout));
}

async function indexInstalledPackages(
	workspace: string,
	index: RegistryIndex,
): Promise<void> {
	const store = join(workspace, "node_modules", ".pnpm");
	for (const entry of await readdir(store, { withFileTypes: true })) {
		if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
		const modules = join(store, entry.name, "node_modules");
		let children: Dirent[];
		try {
			children = await readdir(modules, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const child of children) {
			if (!child.isDirectory()) continue;
			const scope = join(modules, child.name);
			const roots = child.name.startsWith("@")
				? (await readdir(scope, { withFileTypes: true }))
						.filter((item) => item.isDirectory())
						.map((item) => join(scope, item.name))
				: [scope];
			for (const root of roots) {
				let manifest: Package;
				try {
					manifest = packageSchema.parse(
						JSON.parse(await readFile(join(root, "package.json"), "utf8")),
					);
				} catch {
					continue;
				}
				if (manifest.name.startsWith("@hobo-labs/")) continue;
				addPackage(index, { manifest, root });
			}
		}
	}
}

export function checkDependencyProtocols(manifest: Package): void {
	for (const dependencies of [
		manifest.dependencies,
		manifest.optionalDependencies,
		manifest.peerDependencies,
	])
		for (const spec of Object.values(dependencies ?? {})) {
			const range = /^[A-Za-z0-9.*+^~><=| _-]+$/u;
			const alias =
				/^npm:(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*@[A-Za-z0-9.*+^~><=| _-]+$/u;
			if (!range.test(spec) && !alias.test(spec))
				throw new Error(
					`Package ${manifest.name} uses a non-registry dependency`,
				);
		}
}

async function stageOfflineDependency(root: string, source: string) {
	await cp(root, source, {
		recursive: true,
		filter: (file) => {
			const parts = relative(root, file).split(sep);
			return !parts.some(
				(part) =>
					part === "node_modules" ||
					part === ".npmrc" ||
					part === ".env" ||
					part.startsWith(".env."),
			);
		},
	});
	if (!(await lstat(join(source, "package.json"))).isFile())
		throw new Error("Expected a regular package manifest");
	const manifest = packageSchema.parse(
		JSON.parse(await readFile(join(source, "package.json"), "utf8")),
	);
	delete manifest.scripts;
	delete manifest.devEngines;
	await writeFile(join(source, "package.json"), JSON.stringify(manifest));
	return manifest;
}

async function packOfflineBatch(
	roots: string[],
	packDir: string,
	cacheDir: string,
): Promise<Buffer[]> {
	const dir = await mkdtemp(join(packDir, "pkg-"));
	try {
		const sources: string[] = [];
		const expected: string[] = [];
		for (const root of roots) {
			const source = `./source-${sources.length}`;
			const manifest = await stageOfflineDependency(root, join(dir, source));
			expected.push(`${manifest.name}@${manifest.version}`);
			sources.push(source);
		}
		const userConfig = join(dir, "user.npmrc");
		const globalConfig = join(dir, "global.npmrc");
		await writeFile(userConfig, "");
		await writeFile(globalConfig, "");
		const result = await exec(
			"npm",
			[
				"pack",
				"--json",
				"--ignore-scripts",
				"--userconfig",
				userConfig,
				"--globalconfig",
				globalConfig,
				"--offline",
				"--cache",
				cacheDir,
				"--pack-destination",
				dir,
				...sources,
			],
			{
				cwd: dir,
				env: isolatedProcessEnv(),
				maxBuffer: roots.length * 4 * 1024 * 1024,
			},
		);
		const entries = z
			.array(z.object({ id: z.string(), filename: z.string() }))
			.length(roots.length)
			.parse(JSON.parse(result.stdout));
		const files = new Map(entries.map(({ id, filename }) => [id, filename]));
		if (new Set(files.values()).size !== roots.length)
			throw new Error("Duplicate package archive");
		const archives: Buffer[] = [];
		for (const id of expected) {
			const filename = files.get(id);
			if (!filename || !/^[a-zA-Z0-9._+-]+[.]tgz$/u.test(filename))
				throw new Error("Invalid package archive name");
			archives.push(await readFile(join(dir, filename)));
		}
		return archives;
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

export async function packOfflineDependency(
	root: string,
	packDir: string,
	cacheDir: string,
): Promise<Buffer> {
	const [archive] = await packOfflineBatch([root], packDir, cacheDir);
	if (!archive) throw new Error("Missing package archive");
	return archive;
}

function requiredDependencies(manifest: Package) {
	return Object.keys(manifest.dependencies ?? {}).filter(
		(name) => !Object.hasOwn(manifest.optionalDependencies ?? {}, name),
	);
}

export async function registry(
	index: RegistryIndex,
	packDir: string,
	cacheDir: string,
	pack?: typeof packOfflineDependency,
	required: readonly string[] = [],
): Promise<{ url: string; close: () => Promise<void> }> {
	const pending = new Set<Promise<void>>();
	const archives = new Map<string, Promise<Buffer>>();
	let slots = 3;
	const waiters: (() => void)[] = [];
	const withSlot = async <T,>(work: () => Promise<T>): Promise<T> => {
		if (slots > 0) slots -= 1;
		else await new Promise<void>((done) => waiters.push(done));
		try {
			return await work();
		} finally {
			const next = waiters.shift();
			if (next) next();
			else slots += 1;
		}
	};
	let batch: { roots: string[]; result: Promise<Buffer[]> } | undefined;
	const enqueue = async (root: string) => {
		if (pack) return withSlot(() => pack(root, packDir, cacheDir));
		if (!batch || batch.roots.length >= 8) {
			const roots: string[] = [];
			const result = Promise.resolve().then(() => {
				if (batch?.roots === roots) batch = undefined;
				return withSlot(() => packOfflineBatch(roots, packDir, cacheDir));
			});
			batch = { roots, result };
		}
		const current = batch;
		const position = current.roots.push(root) - 1;
		try {
			const item = (await current.result)[position];
			if (!item) throw new Error("Missing package archive");
			return item;
		} catch (error) {
			if (current.roots.length === 1) throw error;
			return withSlot(() => packOfflineDependency(root, packDir, cacheDir));
		}
	};
	const packed = async (entry: RegistryPackage): Promise<Buffer> => {
		if (entry.archive !== undefined) return entry.archive;
		const root = entry.root;
		if (!root) throw new Error("Registry package has no source");
		const key = `${entry.manifest.name}@${entry.manifest.version}`;
		let work = archives.get(key);
		if (!work) {
			work = enqueue(root);
			archives.set(key, work);
		}
		return work;
	};
	const names = new Set(required);
	const preparing: Promise<Buffer>[] = [];
	for (const name of names) {
		const versions = index.get(name);
		if (versions?.size !== 1) continue;
		for (const item of versions.values()) {
			if (!item.root) continue;
			for (const dependency of requiredDependencies(item.manifest))
				names.add(dependency);
			preparing.push(packed(item));
		}
	}
	const prepared = Promise.allSettled(preparing);
	const serve = async (
		request: IncomingMessage,
		response: ServerResponse,
	): Promise<void> => {
		const url = decodeURIComponent(request.url ?? "");
		const isArchive = url.startsWith("/tar/");
		const key = url.slice(isArchive ? 5 : 1);
		const split = isArchive ? key.lastIndexOf("@") : -1;
		const name = isArchive ? key.slice(0, split) : key;
		const requested = isArchive ? key.slice(split + 1) : undefined;
		const versions = index.get(name);
		if (!versions || (isArchive && (!requested || !versions.has(requested)))) {
			response.writeHead(404);
			response.end();
			return;
		}
		if (requested) {
			const item = versions.get(requested);
			if (!item) throw new Error("Registry archive disappeared");
			response.writeHead(200, { "content-type": "application/octet-stream" });
			response.end(await packed(item));
			return;
		}
		const address = z
			.object({ port: z.number().int().positive() })
			.parse(server.address());
		const versionEntries = await Promise.all(
			[...versions].map(async ([version, item]) => {
				checkDependencyProtocols(item.manifest);
				const bytes = await packed(item);
				return [
					version,
					{
						...item.manifest,
						dist: {
							tarball: `http://127.0.0.1:${address.port}/tar/${encodeURIComponent(name)}@${encodeURIComponent(version)}`,
							integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
						},
					},
				] as const;
			}),
		);
		response.writeHead(200, { "content-type": "application/json" });
		response.end(
			JSON.stringify({ name, versions: Object.fromEntries(versionEntries) }),
		);
	};
	const server = createServer((request, response) => {
		const work = serve(request, response).catch(() => {
			if (response.headersSent) response.destroy();
			else {
				response.writeHead(500);
				response.end();
			}
		});
		pending.add(work);
		void work.then(
			() => pending.delete(work),
			() => pending.delete(work),
		);
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	const address = z
		.object({ port: z.number().int().positive() })
		.parse(server.address());
	return {
		url: `http://127.0.0.1:${address.port}/`,
		close: async () => {
			try {
				await new Promise<void>((done, fail) =>
					server.close((error) => (error ? fail(error) : done())),
				);
			} finally {
				await prepared;
				await Promise.allSettled(pending);
				await Promise.allSettled(archives.values());
			}
		},
	};
}

async function filesUnder(root: string): Promise<string[]> {
	const result: string[] = [];
	async function walk(dir: string): Promise<void> {
		for (const entry of await readdir(dir, { withFileTypes: true })) {
			const file = join(dir, entry.name);
			if (entry.isDirectory()) await walk(file);
			else if (entry.isFile()) result.push(relative(root, file));
			else throw new Error(`Unexpected archive entry: ${file}`);
		}
	}
	await walk(root);
	return result.sort();
}

async function verifyArchiveBytes(
	archive: string,
	workspace: string,
	temp: string,
): Promise<void> {
	const listing = await exec("tar", ["-tvzf", archive], {
		maxBuffer: 16 * 1024 * 1024,
	});
	for (const line of listing.stdout.split("\n").filter(Boolean))
		if (!line.startsWith("-") && !line.startsWith("d"))
			throw new Error("CLI archive contains a link or unsupported entry");
	const names = await exec("tar", ["-tzf", archive], {
		maxBuffer: 16 * 1024 * 1024,
	});
	for (const name of names.stdout.split("\n").filter(Boolean))
		if (!name.startsWith("package/") || name.split("/").includes(".."))
			throw new Error("CLI archive contains an unsafe path");
	const unpacked = await mkdtemp(join(temp, "archive-"));

	await exec("tar", ["-xzf", archive, "-C", unpacked]);
	const pkg = join(unpacked, "package");
	const provenance = provenanceSchema.parse(
		JSON.parse(await readFile(join(pkg, "BUNDLE-PROVENANCE.json"), "utf8")),
	);
	const expected: string[] = [];
	if (
		JSON.parse(await readFile(join(pkg, "package.json"), "utf8")).name ===
		"@hobo-labs/sdk"
	)
		for (const assetRoot of ["patterns", "atoms", "vocabulary"]) {
			const source = join(
				workspace,
				"packages/internal/core/patterns",
				assetRoot,
			);
			for (const name of await filesUnder(source))
				expected.push(join(assetRoot, name));
		}
	const actual = Object.keys(provenance.assets).sort();
	if (JSON.stringify(expected.sort()) !== JSON.stringify(actual))
		throw new Error("CLI archive asset list differs from the source");
	for (const asset of actual) {
		const source = join(workspace, "packages/internal/core/patterns", asset);
		const archived = await readFile(
			join(pkg, "dist/packages/internal/core/patterns", asset),
		);
		if (
			!(await readFile(source)).equals(archived) ||
			createHash("sha256").update(archived).digest("hex") !==
				provenance.assets[asset]
		)
			throw new Error(`CLI archive asset bytes differ: ${asset}`);
	}
	await verifyCliProvenance(
		workspace,
		pkg,
		completeProvenanceSchema.parse(provenance),
	);
}

export async function verifyCliSdkArtifacts(
	stage: string,
	workspace: string,
): Promise<void> {
	const artifacts = artifactsSchema.parse(
		JSON.parse(await readFile(join(stage, "MANIFEST.json"), "utf8")),
	);
	const temp = await mkdtemp(join(tmpdir(), "hobo-cli-sdk-verify-"));
	const index: RegistryIndex = new Map();
	try {
		const archives: string[] = [];
		const required: string[] = [];
		let protobufRange: string | undefined;
		for (const pkg of artifacts.packages) {
			if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.tgz$/u.test(pkg.file))
				throw new Error("Unsafe SDK artifact name");
			const file = join(stage, pkg.file);
			const manifest = await manifestFromArchive(file);
			checkDependencyProtocols(manifest);
			if (
				manifest.name !== pkg.public ||
				manifest.version !== artifacts.version
			)
				throw new Error(`SDK artifact manifest mismatch: ${pkg.file}`);
			if (index.get(manifest.name)?.has(manifest.version))
				throw new Error(
					`Duplicate SDK artifact: ${manifest.name}@${manifest.version}`,
				);
			addPackage(index, { manifest, archive: await readFile(file) });
			await verifyArchiveBytes(file, workspace, temp);
			archives.push(file);
			required.push(...requiredDependencies(manifest));
			if (pkg.workspace === "@hobo/policy")
				protobufRange = manifest.dependencies?.["@bufbuild/protobuf"];
		}
		assertCompleteSdkManifest(artifacts);
		if (!protobufRange)
			throw new Error("Staged broker has no protobuf runtime dependency");
		await indexInstalledPackages(workspace, index);
		const cache = join(temp, "npm-cache");
		const packs = join(temp, "packs");
		const consumer = join(temp, "consumer");
		await mkdir(cache);
		await mkdir(packs);
		await mkdir(consumer);
		const userConfig = join(temp, "user.npmrc");
		const globalConfig = join(temp, "global.npmrc");
		await writeFile(userConfig, "");
		await writeFile(globalConfig, "");
		const env = isolatedProcessEnv();
		await writeFile(
			join(consumer, "package.json"),
			JSON.stringify({
				name: "cli-sdk-consumer",
				overrides: { "effect@~4.1.7": "4.2.1" },
				version: "1.0.0",
				private: true,
				type: "module",
			}),
		);
		const peers = [
			"react@19.2.3",
			"react-dom@19.2.3",
			"@types/react@19.2.2",
			"eventsource@4.1.1",
			"@cloudflare/workers-types@5.20261117.1",
			"drizzle-orm@1.0.0-rc.5",
			"vitest@5.1.2",
			`@bufbuild/protobuf@${protobufRange}`,
		];
		for (const spec of peers)
			required.push(spec.slice(0, spec.lastIndexOf("@")));
		const server = await registry(index, packs, cache, undefined, required);
		try {
			const npm = [
				"--registry",
				server.url,
				"--cache",
				cache,
				"--userconfig",
				userConfig,
				"--globalconfig",
				globalConfig,
				"--fetch-timeout=600000",
				"--fetch-retries=2",
				"--fetch-retry-mintimeout=100",
				"--fetch-retry-maxtimeout=1000",
			];
			await exec(
				"npm",
				[
					"install",
					"--ignore-scripts",
					"--no-audit",
					"--no-fund",
					...npm,
					...archives,
					...peers,
				],
				{
					cwd: consumer,
					env,
					maxBuffer: 16 * 1024 * 1024,
					timeout: SDK_CONSUMER_INSTALL_TIMEOUT_MS,
				},
			);
			await exec("npm", ["ls", "--all", "--json", ...npm], {
				cwd: consumer,
				env,
				maxBuffer: 16 * 1024 * 1024,
				timeout: 120_000,
			});
			await cp(
				join(
					dirname(fileURLToPath(import.meta.url)),
					"cli-sdk-acceptance-child.mts",
				),
				join(consumer, "acceptance.mts"),
			);
			await exec(
				process.execPath,
				[
					"--experimental-strip-types",
					"--no-warnings",
					join(consumer, "acceptance.mts"),
					workspace,
				],
				{
					cwd: consumer,
					env,
					maxBuffer: 16 * 1024 * 1024,
					timeout: 120_000,
				},
			);
			await cp(
				join(
					dirname(fileURLToPath(import.meta.url)),
					"financial-sdk-acceptance-child.mts",
				),
				join(consumer, "financial-acceptance.mts"),
			);
			await cp(
				join(
					dirname(fileURLToPath(import.meta.url)),
					"fixtures/financial-sdk-scenario.json",
				),
				join(consumer, "financial-scenario.json"),
			);
			await exec(
				process.execPath,
				[
					"--experimental-strip-types",
					"--no-warnings",
					join(consumer, "financial-acceptance.mts"),
				],
				{ cwd: consumer, env, maxBuffer: 16 * 1024 * 1024, timeout: 120_000 },
			);
			await cp(
				join(
					dirname(fileURLToPath(import.meta.url)),
					"iac-sdk-acceptance-child.mts",
				),
				join(consumer, "iac-acceptance.mts"),
			);
			await exec(
				process.execPath,
				[
					"--experimental-strip-types",
					"--no-warnings",
					join(consumer, "iac-acceptance.mts"),
				],
				{ cwd: consumer, env, maxBuffer: 16 * 1024 * 1024, timeout: 120_000 },
			);
			await writeFile(
				join(consumer, "identity.ts"),
				[
					'import type { DevRuntime, DevBindlePlan } from "@hobo-labs/cli/commands";',
					'import { parseArgv as rootParse, CANONICAL_VERBS as rootVerbs } from "@hobo-labs/cli/commands";',
					'import { parseArgv as subParse, CANONICAL_VERBS as subVerbs } from "@hobo-labs/cli/commands/argv";',
					"const rootToSub: typeof subParse = rootParse; const subToRoot: typeof rootParse = subParse;",
					"const rootVerbsToSub: typeof subVerbs = rootVerbs; const subVerbsToRoot: typeof rootVerbs = subVerbs;",
					"void [rootToSub, subToRoot, rootVerbsToSub, subVerbsToRoot];",
					'import type { ComponentHostPort, Streamer, ParsedComponentDescriptor, ProviderDescriptor, LinkRequest, HttpRequest } from "@hobo-labs/core";',
					"declare const host: ComponentHostPort; declare const streamer: Streamer;",
					"declare const component: ParsedComponentDescriptor; declare const providers: readonly ProviderDescriptor[];",
					"declare const links: readonly LinkRequest[]; declare const probe: HttpRequest;",
					"const plan: DevBindlePlan = { component, providers, links, probe };",
					"const runtime: DevRuntime = { componentHost: host, streamer, plan, readEvents: () => [] }; void runtime;",
				].join("\n"),
			);
			await writeFile(
				join(consumer, "tsconfig.json"),
				JSON.stringify({
					compilerOptions: {
						strict: true,
						noEmit: true,
						target: "ES2022",
						module: "NodeNext",
						moduleResolution: "NodeNext",
						types: [],
						skipLibCheck: false,
					},
					include: ["identity.ts"],
				}),
			);
			await exec(
				process.execPath,
				[
					join(consumer, "node_modules/typescript/bin/tsc"),
					"-p",
					"tsconfig.json",
				],
				{
					cwd: consumer,
					env,
					maxBuffer: 16 * 1024 * 1024,
					timeout: 120_000,
				},
			);
			await writeFile(
				join(consumer, "iac-tsconfig.json"),
				JSON.stringify({
					extends: "./tsconfig.json",
					compilerOptions: { skipLibCheck: true },
					include: ["iac-acceptance.mts"],
				}),
			);
			await exec(
				process.execPath,
				[
					join(consumer, "node_modules/typescript/bin/tsc"),
					"-p",
					"iac-tsconfig.json",
				],
				{ cwd: consumer, env, maxBuffer: 16 * 1024 * 1024, timeout: 120_000 },
			);
		} finally {
			await server.close();
		}
	} finally {
		await rm(temp, { recursive: true, force: true });
	}
}

const invoked = process.argv[1];
if (invoked && import.meta.url === pathToFileURL(resolve(invoked)).href) {
	const stage = process.argv[2];
	const workspace =
		process.argv[3] ??
		resolve(dirname(fileURLToPath(import.meta.url)), "../..");
	if (!stage)
		throw new Error("Usage: verify-cli-sdk-artifacts <stage> [workspace]");
	await verifyCliSdkArtifacts(resolve(stage), resolve(workspace));
	console.log("Staged CLI SDK clean-install acceptance passed");
}
