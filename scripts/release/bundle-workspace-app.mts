import {
	chmodSync,
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { build, type Plugin } from "esbuild";
import { z } from "zod";
import { packageDirsByName } from "../lib/workspace-packages.mts";

const repoRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));

export const WORKER_ENTRIES = [
	"apps/cli/dist/local-deployment-worker.js",
	"apps/cli/dist/typescript-loader.js",
	"packages/internal/runtime/local/dist/eventstore/storage-worker.js",
	"packages/internal/providers/data/node-sqlite/dist/install.js",
	"apps/ci/dist/isolated-owner-fetch-child.js",
];

export const EXTERNAL = [
	"@effect/platform-bun",
	"@effect/platform-bun/*",
	"react-devtools-core",
	"@bitwarden/sdk-napi*",
	"esbuild",
	"oxc-transform",
];

export const OPTIONAL_EXTERNAL = new Set([
	"@effect/platform-bun",
	"react-devtools-core",
]);

const BUNDLE_ROOT = "__hoboBundleRoot";

const PackageBin = z.union([z.string(), z.record(z.string(), z.string())]);

const PackageManifest = z.object({
	name: z.string().optional(),
	version: z.string().optional(),
	files: z.array(z.string()).optional(),
	bin: PackageBin.optional(),
	dependencies: z.record(z.string(), z.string()).optional(),
	peerDependencies: z.record(z.string(), z.string()).optional(),
});

export type PackageManifest = z.infer<typeof PackageManifest>;

export function readManifest(directory: string): PackageManifest {
	return PackageManifest.parse(
		JSON.parse(readFileSync(join(directory, "package.json"), "utf8")),
	);
}

interface BundleManifest {
	name: string;
	version: string;
	private: true;
	type: "module";
	bin?: z.infer<typeof PackageBin>;
	dependencies: Readonly<Record<string, string>>;
}

const BANNER = [
	"import{createRequire as __hoboCreateRequire}from'node:module';",
	"import{fileURLToPath as __hoboFileURLToPath}from'node:url';",
	"import{dirname as __hoboDirname}from'node:path';",
	"const require=__hoboCreateRequire(import.meta.url);",
	"const __filename=__hoboFileURLToPath(import.meta.url);",
	"const __dirname=__hoboDirname(__filename);",
].join("");

export interface BundleOptions {
	readonly packageDir: string;
	readonly entries: readonly string[];
	readonly outdir: string;
	readonly runtime?: readonly string[];
	readonly overlay?: string;
	readonly exclude?: readonly string[];
	readonly root?: string;
}

export interface BundleSummary {
	readonly bytes: number;
	readonly dependencies: Readonly<Record<string, string>>;
	readonly files: number;
	readonly packages: number;
}

export function packageName(specifier: string): string {
	const parts = specifier.split("/");
	return specifier.startsWith("@")
		? parts.slice(0, 2).join("/")
		: (parts[0] ?? specifier);
}

export function workspaceModulePath(
	file: string,
	root = repoRoot,
): string | undefined {
	const path = relative(root, file);
	if (path.startsWith("..") || path.split(sep).includes("node_modules"))
		return undefined;
	return path.split(sep).join("/");
}

export function appPath(repoPath: string, packageDir: string): string {
	return relative(packageDir, repoPath)
		.split(sep)
		.map((segment) => (segment === ".." ? "_.._" : segment))
		.join("/");
}

export function rewriteImportMeta(source: string, path: string): string {
	return source.replaceAll(
		"import.meta.url",
		`new URL(${JSON.stringify(path)},${BUNDLE_ROOT}).href`,
	);
}

function bundleRootBanner(outdir: string, file: string): string {
	const up = relative(dirname(file), outdir).split(sep).join("/") || ".";
	return `const ${BUNDLE_ROOT}=new URL(${JSON.stringify(`${up}/`)},import.meta.url);`;
}

function workspaceUrls(root: string, packageDir: string): Plugin {
	return {
		name: "hobo-workspace-urls",
		setup(context) {
			context.onLoad({ filter: /\.js$/ }, (args) => {
				const path = workspaceModulePath(args.path, root);
				if (path === undefined) return undefined;
				const source = readFileSync(args.path, "utf8");
				if (!source.includes("import.meta.url")) return undefined;
				return {
					contents: rewriteImportMeta(source, appPath(path, packageDir)),
					loader: "js",
				};
			});
		},
	};
}

const OverlayManifest = z.array(
	z.object({ name: z.string(), workspace: z.string() }),
);

const OverlayProvenance = z.object({
	packages: z.record(z.string(), z.object({ path: z.string() })),
});

interface OverlayPackage {
	readonly names: readonly string[];
	readonly directory: string;
	readonly workspaceDir: string;
	readonly origins?: ReadonlyMap<string, string>;
}

export function readOverlay(
	overlay: string,
	root = repoRoot,
): OverlayPackage[] {
	const directories = existsSync(join(root, "pnpm-workspace.yaml"))
		? packageDirsByName(root)
		: workspaceDirectories(root);
	const base = realpathSync(root);
	const modules = join(realpathSync(overlay), "node_modules");
	function verifiedWorkspace(workspace: string, path?: string) {
		const directory = directories.get(workspace);
		if (
			!directory ||
			(path !== undefined && directory !== path) ||
			!resolve(base, directory).startsWith(base + sep) ||
			realpathSync(join(base, directory)) !== join(base, directory)
		)
			throw new Error(`unverified overlay workspace ${workspace}`);
		return directory;
	}
	return OverlayManifest.parse(
		JSON.parse(readFileSync(join(overlay, "sdk-overlay.json"), "utf8")),
	).map(({ name, workspace }) => {
		const directory = join(modules, name);
		if (
			!directory.startsWith(modules + sep) ||
			realpathSync(directory) !== directory
		)
			throw new Error(`invalid overlay package ${name}`);
		const owner = {
			names: [name],
			directory,
			workspaceDir: verifiedWorkspace(workspace),
		};
		const provenance = join(directory, "BUNDLE-PROVENANCE.json");
		if (!existsSync(provenance)) return owner;
		const { packages } = OverlayProvenance.parse(
			JSON.parse(readFileSync(provenance, "utf8")),
		);
		const origins = new Map<string, string>();
		for (const [source, { path }] of Object.entries(packages))
			origins.set(
				join(directory, "dist", path),
				verifiedWorkspace(source, path),
			);
		return { ...owner, origins };
	});
}

export function overlayOwner(
	packages: readonly OverlayPackage[],
	file: string,
): OverlayPackage | undefined {
	const owner = packages.find(
		(candidate) =>
			file === candidate.directory ||
			file.startsWith(candidate.directory + sep),
	);
	if (!owner || file === owner.directory) return owner;
	if (resolve(file) !== file)
		throw new Error(`noncanonical SDK workspace path ${file}`);
	if (!owner.origins) {
		if (
			!/^dist\/(?:apps|packages|tools|external)\//u.test(
				relative(owner.directory, file).split(sep).join("/"),
			)
		)
			return owner;
	} else {
		for (
			let dir = dirname(file);
			dir.startsWith(owner.directory + sep);
			dir = dirname(dir)
		) {
			const workspaceDir = owner.origins.get(dir);
			if (workspaceDir) return { ...owner, workspaceDir };
		}
	}
	throw new Error(`unverified SDK workspace for ${file}`);
}

function sdkOverlay(
	root: string,
	packageDir: string,
	overlay: string,
	packages: readonly OverlayPackage[],
): Plugin {
	const names = new Set(packages.flatMap((candidate) => candidate.names));
	return {
		name: "hobo-sdk-overlay",
		setup(context) {
			context.onResolve({ filter: /^[^./#]/ }, async (args) => {
				if (args.pluginData === OVERLAY_RESOLVED || isBuiltin(args.path))
					return undefined;
				const owner = overlayOwner(packages, args.importer);
				const fromOverlay = names.has(packageName(args.path));
				if (!fromOverlay && owner === undefined) return undefined;
				const directories = fromOverlay
					? [overlay]
					: owner?.origins
						? [join(root, owner.workspaceDir)]
						: [
								join(root, owner?.workspaceDir ?? packageDir),
								join(root, packageDir),
								...packages.map((candidate) =>
									join(root, candidate.workspaceDir),
								),
							];
				let resolved = await context.resolve(args.path, {
					kind: args.kind,
					resolveDir: directories[0] ?? overlay,
					pluginData: OVERLAY_RESOLVED,
				});
				for (const resolveDir of directories.slice(1)) {
					if (resolved.errors.length === 0) break;
					resolved = await context.resolve(args.path, {
						kind: args.kind,
						resolveDir,
						pluginData: OVERLAY_RESOLVED,
					});
				}
				if (resolved.errors.length > 0) return { errors: resolved.errors };
				return {
					path: resolved.path,
					external: resolved.external,
					namespace: resolved.namespace,
					sideEffects: resolved.sideEffects,
				};
			});
			context.onLoad({ filter: /\.js$/ }, (args) => {
				if (overlayOwner(packages, args.path) === undefined) return undefined;
				const source = readFileSync(args.path, "utf8");
				if (!source.includes("import.meta.url")) return undefined;
				return {
					contents: rewriteImportMeta(
						source,
						relative(realpathSync(overlay), args.path).split(sep).join("/"),
					),
					loader: "js",
				};
			});
		},
	};
}

const OVERLAY_RESOLVED = Symbol("hobo-sdk-overlay");

function copyOverlay(
	overlay: string,
	packages: readonly OverlayPackage[],
	outdir: string,
): void {
	const realOverlay = realpathSync(overlay);
	for (const candidate of packages) {
		const target = join(outdir, relative(realOverlay, candidate.directory));
		cpSync(candidate.directory, target, { recursive: true });
		for (const name of candidate.names) {
			const link = join(outdir, "node_modules", ...name.split("/"));
			if (existsSync(link)) continue;
			mkdirSync(dirname(link), { recursive: true });
			symlinkSync(relative(dirname(link), target), link);
		}
	}
}

export function shippedFiles(directory: string, root = repoRoot): string[] {
	const files = (readManifest(join(root, directory)).files ?? []).filter(
		(file) =>
			file !== "dist" &&
			!file.startsWith("dist/") &&
			existsSync(join(root, directory, file)),
	);
	if (existsSync(join(root, directory, "dist", "client")))
		files.push("dist/client");
	return files;
}

function packageOf(file: string, root: string): string {
	const path = relative(root, dirname(resolve(root, file)));
	const parts = path.split(sep);
	if (!path || isAbsolute(path) || parts[0] === "..")
		throw new Error(`no workspace package for ${file}`);
	while (parts.length > 0) {
		const manifest = join(root, ...parts, "package.json");
		const entry = lstatSync(manifest, { throwIfNoEntry: false });
		if (entry) {
			if (!entry.isFile() || realpathSync(manifest) !== manifest)
				throw new Error(`invalid workspace manifest for ${file}`);
			return parts.join("/");
		}
		parts.pop();
	}
	throw new Error(`no workspace package for ${file}`);
}

function packageRootOf(resolved: string, name: string): string {
	let directory = dirname(resolved);
	for (;;) {
		if (
			existsSync(join(directory, "package.json")) &&
			readManifest(directory).name === name
		)
			return directory;
		const parent = dirname(directory);
		if (parent === directory)
			throw new Error(`cannot find the package root of ${name}`);
		directory = parent;
	}
}

function installedPackage(
	name: string,
	fromDirectory: string,
	root: string,
): string | undefined {
	const require = createRequire(join(root, fromDirectory, "package.json"));
	for (const lookup of require.resolve.paths(name) ?? []) {
		const candidate = join(lookup, ...name.split("/"));
		if (existsSync(join(candidate, "package.json")))
			return realpathSync(candidate);
	}
	try {
		return realpathSync(packageRootOf(require.resolve(name), name));
	} catch {
		return undefined;
	}
}

function versionOf(packageRoot: string): string {
	return readManifest(packageRoot).version ?? "0.0.0";
}

export function pnpmEntryOf(packageRoot: string): string {
	const marker = `${sep}node_modules${sep}.pnpm${sep}`;
	const at = packageRoot.lastIndexOf(marker);
	if (at < 0)
		throw new Error(`${packageRoot} is not in the pnpm virtual store`);
	const id = packageRoot.slice(at + marker.length).split(sep)[0];
	if (!id) throw new Error(`${packageRoot} has no pnpm store entry`);
	return packageRoot.slice(0, at + marker.length) + id;
}

function linkedDependencies(entry: string): string[] {
	const modules = join(entry, "node_modules");
	const links: string[] = [];
	for (const name of readdirSync(modules)) {
		const paths = name.startsWith("@")
			? readdirSync(join(modules, name)).map((inner) =>
					join(modules, name, inner),
				)
			: [join(modules, name)];
		for (const path of paths)
			if (lstatSync(path).isSymbolicLink() && existsSync(path))
				links.push(realpathSync(path));
	}
	return links;
}

export function copyDependencyClosure(
	packageRoots: ReadonlyMap<string, string>,
	outdir: string,
): number {
	const store = join(outdir, "node_modules", ".pnpm");
	const copied = new Set<string>();
	const pending = [...packageRoots.values()].map(pnpmEntryOf);
	while (pending.length > 0) {
		const entry = pending.pop();
		if (entry === undefined || copied.has(entry)) continue;
		copied.add(entry);
		const target = join(store, entry.split(sep).at(-1) ?? "");
		cpSync(entry, target, { recursive: true, verbatimSymlinks: true });
		for (const dependency of linkedDependencies(entry))
			pending.push(pnpmEntryOf(dependency));
	}
	for (const [name, packageRoot] of packageRoots) {
		const entry = pnpmEntryOf(packageRoot);
		const link = join(outdir, "node_modules", ...name.split("/"));
		mkdirSync(dirname(link), { recursive: true });
		symlinkSync(
			relative(
				dirname(link),
				join(store, entry.split(sep).at(-1) ?? "", "node_modules", name),
			),
			link,
		);
	}
	return copied.size;
}

function workspaceDirectories(root: string): Map<string, string> {
	const directories = new Map<string, string>();
	const visit = (directory: string): void => {
		if (existsSync(join(directory, "package.json"))) {
			const { name } = readManifest(directory);
			if (name) directories.set(name, relative(root, directory));
		}
		for (const entry of readdirSync(directory, { withFileTypes: true }))
			if (
				entry.isDirectory() &&
				!entry.name.startsWith(".") &&
				!["node_modules", "dist", "src", "test"].includes(entry.name)
			)
				visit(join(directory, entry.name));
	};
	for (const top of ["packages", "apps", "tools"])
		if (existsSync(join(root, top))) visit(join(root, top));
	return directories;
}

export function workspaceClosure(
	packageDir: string,
	root = repoRoot,
): Set<string> {
	const directories = workspaceDirectories(root);
	const closure = new Set<string>();
	const walk = [packageDir];
	while (walk.length > 0) {
		const directory = walk.pop() ?? packageDir;
		if (closure.has(directory)) continue;
		closure.add(directory);
		const manifest = readManifest(join(root, directory));
		for (const [name, version] of Object.entries(manifest.dependencies ?? {}))
			if (version.startsWith("workspace:")) {
				const dependency = directories.get(name);
				if (dependency !== undefined) walk.push(dependency);
			}
	}
	return closure;
}

export function loadedAtRunTime(
	manifest: PackageManifest,
	source: string,
): string[] {
	return Object.entries(manifest.dependencies ?? {})
		.filter(([name, version]) => {
			if (version.startsWith("workspace:") || OPTIONAL_EXTERNAL.has(name))
				return false;
			const escaped = name.replace(/[.*+?^${}()|[\]\\/]/gu, "\\$&");
			return new RegExp(
				`(?:require|resolve|\\))\\(\\s*["'\`]${escaped}(?:/[^"'\`]*)?["'\`]`,
				"u",
			).test(source);
		})
		.map(([name]) => name);
}

export function binCommands(
	name: string,
	manifest: PackageManifest,
): ReadonlyMap<string, string> {
	const { bin } = manifest;
	if (bin === undefined) return new Map();
	const single = z.string().safeParse(bin);
	return single.success
		? new Map([[name.split("/").at(-1) ?? name, single.data]])
		: new Map(Object.entries(z.record(z.string(), z.string()).parse(bin)));
}

function linkBins(
	packageRoots: ReadonlyMap<string, string>,
	outdir: string,
): void {
	const binDir = join(outdir, "node_modules", ".bin");
	for (const [name, packageRoot] of packageRoots) {
		for (const [command, path] of binCommands(
			name,
			readManifest(packageRoot),
		)) {
			mkdirSync(binDir, { recursive: true });
			const link = join(binDir, command);
			if (!existsSync(link))
				symlinkSync(join("..", ...name.split("/"), path), link);
		}
	}
}

function directorySize(path: string): number {
	const stat = lstatSync(path);
	if (stat.isSymbolicLink()) return 0;
	if (!stat.isDirectory()) return stat.size;
	return readdirSync(path).reduce(
		(total, entry) => total + directorySize(join(path, entry)),
		0,
	);
}

function bundleManifest(
	manifest: PackageManifest,
	dependencies: Readonly<Record<string, string>>,
): BundleManifest {
	const bundle: BundleManifest = {
		name: manifest.name ?? "hobo-bundle",
		version: manifest.version ?? "0.0.0",
		private: true,
		type: "module",
		dependencies,
	};
	if (manifest.bin !== undefined) bundle.bin = manifest.bin;
	return bundle;
}

export async function bundleWorkspaceApp(
	options: BundleOptions,
): Promise<BundleSummary> {
	const root = realpathSync(options.root ?? repoRoot);
	const { packageDir, outdir } = options;
	rmSync(outdir, { recursive: true, force: true });
	const closure = workspaceClosure(packageDir, root);
	const entries = [
		...options.entries.map((entry) => join(packageDir, entry)),
		...WORKER_ENTRIES.filter((entry) => {
			const file = join(root, entry);
			const worker = lstatSync(file, { throwIfNoEntry: false });
			if (!worker) return false;
			if (!worker.isFile() || realpathSync(file) !== file)
				throw new Error(`invalid worker entry ${entry}`);
			return closure.has(packageOf(entry, root));
		}),
	];
	const [{ createRequire: createNodeRequire }, { statSync: statPathSync }] =
		await Promise.all([import("node:module"), import("node:fs")]);
	const overlayPackages =
		options.overlay === undefined ? [] : readOverlay(options.overlay, root);
	const plugins = [workspaceUrls(root, packageDir)];
	plugins.push({
		name: "native-node-addons",
		setup(pluginBuild) {
			pluginBuild.onResolve({ filter: /\.node(?:[?#].*)?$/ }, (args) => {
				const cleanPath = args.path.replace(/[?#].*$/u, "");
				if (args.resolveDir) {
					try {
						const resolved = createNodeRequire(
							args.importer || join(args.resolveDir, "__resolve__.cjs"),
						).resolve(cleanPath);
						if (!resolved.endsWith(".node")) return { path: resolved };
					} catch {
						if (
							cleanPath.startsWith(".") &&
							!statPathSync(join(args.resolveDir, cleanPath), {
								throwIfNoEntry: false,
							})?.isFile()
						) {
							for (const ext of [".mjs", ".cjs", ".js"]) {
								const candidate = join(args.resolveDir, `${cleanPath}${ext}`);
								if (
									statPathSync(candidate, { throwIfNoEntry: false })?.isFile()
								)
									return { path: candidate };
							}
						}
					}
				}
				return { path: args.path, external: true };
			});
		},
	});
	const dedupeFallback = new Map<string, string>();
	plugins.push({
		name: "dedupe-bundle-packages",
		setup(pluginBuild) {
			pluginBuild.onResolve(
				{
					filter:
						/^(zod|@bufbuild\/protobuf|alchemy|@better-auth\/core|effect|undici)(\/.*)?$/,
				},
				async (args) => {
					if (args.pluginData?.deduped === true) return undefined;
					const cached = dedupeFallback.get(args.path);
					if (cached !== undefined) return { path: cached };
					const resolved = await pluginBuild.resolve(args.path, {
						resolveDir: join(root, packageDir),
						kind: args.kind,
						pluginData: { deduped: true },
					});
					if (resolved.errors.length === 0 && resolved.path !== "") {
						dedupeFallback.set(args.path, resolved.path);
						return {
							path: resolved.path,
							external: resolved.external,
							sideEffects: resolved.sideEffects,
							namespace: resolved.namespace,
							suffix: resolved.suffix,
						};
					}
					const local = await pluginBuild.resolve(args.path, {
						resolveDir: args.resolveDir,
						kind: args.kind,
						pluginData: { deduped: true },
					});
					if (local.errors.length === 0 && local.path !== "") {
						dedupeFallback.set(args.path, local.path);
						return {
							path: local.path,
							external: local.external,
							sideEffects: local.sideEffects,
							namespace: local.namespace,
							suffix: local.suffix,
						};
					}
					return undefined;
				},
			);
		},
	});
	plugins.push({
		name: "mark-cue-parser-pure",
		setup(pluginBuild) {
			pluginBuild.onLoad(
				{ filter: /_generated\/cue\/.*\/parse\.[jt]s$/ },
				(args) => {
					const source = readFileSync(args.path, "utf8");
					if (!source.includes("cueParser(")) return undefined;
					return {
						contents: source.replaceAll(
							"cueParser(",
							"/*#__PURE__*/ cueParser(",
						),
						loader: args.path.endsWith(".ts") ? "ts" : "js",
					};
				},
			);
		},
	});
	if (options.overlay !== undefined)
		plugins.unshift(
			sdkOverlay(root, packageDir, options.overlay, overlayPackages),
		);
	const tsAutocodeSource = join(
		root,
		"external/ts-autocode/packages/training/dist/source.js",
	);
	const alias: Record<string, string> = existsSync(tsAutocodeSource)
		? { "ts-autocode-training": tsAutocodeSource }
		: {};
	const result = await build({
		absWorkingDir: root,
		entryPoints: [...new Set(entries)],
		outbase: join(root, packageDir),
		outdir,
		bundle: true,
		splitting: true,
		minify: true,
		format: "esm",
		platform: "node",
		target: "node24",
		legalComments: "none",
		alias,
		external: [...EXTERNAL, ...(options.exclude ?? [])],
		metafile: true,
		write: false,
		logLevel: "error",
		plugins,
	});
	for (const output of result.outputFiles) {
		mkdirSync(dirname(output.path), { recursive: true });
		const banner = `${BANNER}${bundleRootBanner(outdir, output.path)}`;
		const text = output.text.startsWith("#!")
			? output.text.replace(/^(#![^\n]*\n)/u, `$1${banner}`)
			: `${banner}${output.text}`;
		writeFileSync(output.path, text);
	}
	const packages = new Set(
		Object.keys(result.metafile.inputs)
			.map((input) => workspaceModulePath(resolve(root, input), root))
			.filter((path) => path !== undefined)
			.map((path) => packageOf(path, root)),
	);
	for (const directory of packages) {
		const target = (path: string) =>
			join(outdir, appPath(`${directory}/${path}`, packageDir));
		for (const file of shippedFiles(directory, root))
			cpSync(join(root, directory, file), target(file), { recursive: true });
		if (directory !== packageDir)
			cpSync(join(root, directory, "package.json"), target("package.json"));
	}
	const packageRoots = new Map<string, string>();
	for (const output of Object.values(result.metafile.outputs))
		for (const imported of output.imports) {
			if (
				!imported.external ||
				isBuiltin(imported.path) ||
				/^[./]/u.test(imported.path)
			)
				continue;
			const name = packageName(imported.path);
			if (OPTIONAL_EXTERNAL.has(name) || packageRoots.has(name)) continue;
			const importer = Object.keys(output.inputs).find((input) =>
				readFileSync(resolve(root, input), "utf8").includes(imported.path),
			);
			const owner =
				importer === undefined
					? undefined
					: overlayOwner(overlayPackages, resolve(root, importer));
			const from =
				owner?.workspaceDir ??
				(importer
					? relative(root, dirname(resolve(root, importer)))
					: packageDir);
			const installed = installedPackage(name, from, root);
			if (installed !== undefined) packageRoots.set(name, installed);
		}
	const sources = new Map<string, string>();
	for (const input of Object.keys(result.metafile.inputs)) {
		const file = resolve(root, input);
		const path = workspaceModulePath(file, root);
		const directory =
			path === undefined
				? overlayOwner(overlayPackages, file)?.workspaceDir
				: packageOf(path, root);
		if (directory === undefined) continue;
		sources.set(
			directory,
			`${sources.get(directory) ?? ""}\n${readFileSync(resolve(root, input), "utf8")}`,
		);
	}
	for (const [directory, source] of sources)
		for (const name of loadedAtRunTime(
			readManifest(join(root, directory)),
			source,
		)) {
			if (packageRoots.has(name)) continue;
			const installed = installedPackage(name, directory, root);
			if (installed !== undefined) packageRoots.set(name, installed);
		}
	for (const name of options.runtime ?? []) {
		const installed = installedPackage(name, packageDir, root);
		if (installed === undefined)
			throw new Error(`${name} is not installed for ${packageDir}`);
		packageRoots.set(name, installed);
	}
	const overlayNames = new Set(overlayPackages.flatMap((entry) => entry.names));
	for (const entry of overlayPackages)
		for (const name of Object.keys({
			...readManifest(entry.directory).dependencies,
			...readManifest(entry.directory).peerDependencies,
		})) {
			if (overlayNames.has(name) || packageRoots.has(name)) continue;
			const installed = installedPackage(name, entry.workspaceDir, root);
			if (installed !== undefined) packageRoots.set(name, installed);
		}
	for (const name of options.exclude ?? []) packageRoots.delete(name);
	copyDependencyClosure(packageRoots, outdir);
	if (options.overlay !== undefined)
		copyOverlay(options.overlay, overlayPackages, outdir);
	linkBins(packageRoots, outdir);
	const manifest = readManifest(join(root, packageDir));
	const dependencies = Object.fromEntries(
		[...packageRoots]
			.map(([name, packageRoot]) => [name, versionOf(packageRoot)] as const)
			.sort(([a], [b]) => a.localeCompare(b)),
	);
	writeFileSync(
		join(outdir, "package.json"),
		`${JSON.stringify(bundleManifest(manifest, dependencies), null, 2)}\n`,
	);
	return {
		bytes: directorySize(outdir),
		dependencies,
		files: result.outputFiles.length,
		packages: packages.size,
	};
}

export function stagePluginClosure(
	root: string,
	packageDir: string,
	pluginDir: string,
	roots: readonly string[],
): number {
	const packageRoots = new Map<string, string>();
	for (const name of roots) {
		const installed = installedPackage(name, packageDir, root);
		if (installed === undefined)
			throw new Error(`${name} is not installed for ${packageDir}`);
		packageRoots.set(name, installed);
	}
	rmSync(pluginDir, { recursive: true, force: true });
	const count = copyDependencyClosure(packageRoots, pluginDir);
	makePluginReadable(pluginDir);
	return count;
}

export function makePluginReadable(path: string): void {
	const entry = lstatSync(path);
	if (entry.isSymbolicLink()) return;
	if (entry.isDirectory()) {
		chmodSync(path, (entry.mode & 0o777) | 0o055);
		for (const name of readdirSync(path)) makePluginReadable(join(path, name));
	} else if (entry.isFile()) {
		chmodSync(
			path,
			(entry.mode & 0o777) | 0o044 | (entry.mode & 0o111 ? 0o011 : 0),
		);
	}
}

interface ParsedBundleArgs {
	packageDir: string;
	entries: readonly string[];
	outdir: string;
	runtime?: readonly string[];
	overlay?: string;
	exclude?: readonly string[];
}

export function parseBundleArgs(argv: readonly string[]): BundleOptions {
	const valued = (flag: string) =>
		argv.flatMap((arg, index) =>
			arg === flag && argv[index + 1] ? [argv[index + 1] ?? ""] : [],
		);
	const positional = argv.filter(
		(arg, index) =>
			!arg.startsWith("--") &&
			argv[index - 1] !== "--entry" &&
			argv[index - 1] !== "--runtime" &&
			argv[index - 1] !== "--exclude" &&
			argv[index - 1] !== "--overlay",
	);
	const entries = valued("--entry");
	const runtime = valued("--runtime");
	const [packageDir, outdir] = positional;
	if (!packageDir || entries.length === 0)
		throw new Error(
			"usage: bundle-workspace-app.mts <package-dir> [outdir] --entry <dist/entry.js> [--entry ...] [--runtime <package> ...]",
		);
	const options: ParsedBundleArgs = {
		packageDir,
		entries,
		outdir: resolve(
			outdir ??
				join(
					repoRoot,
					"node_modules/.cache/hobo-bundle",
					packageDir.replaceAll("/", "-"),
				),
		),
	};
	if (runtime.length > 0) options.runtime = runtime;
	const exclude = valued("--exclude");
	if (exclude.length > 0) options.exclude = exclude;
	const [overlay] = valued("--overlay");
	if (overlay !== undefined) options.overlay = resolve(overlay);
	return options;
}

if (
	process.argv[1] &&
	resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
	const argv = process.argv.slice(2);
	if (argv[0] === "--plugin") {
		const [, packageDir, pluginDir, ...roots] = argv;
		if (!packageDir || !pluginDir || roots.length === 0)
			throw new Error(
				"usage: bundle-workspace-app.mts --plugin <package-dir> <plugin-dir> <package> [...]",
			);
		const entries = stagePluginClosure(
			repoRoot,
			packageDir,
			resolve(pluginDir),
			roots,
		);
		console.log(
			`${packageDir} plugin: ${entries} store entries at ${pluginDir}`,
		);
		process.exit(0);
	}
	const options = parseBundleArgs(argv);
	const summary = await bundleWorkspaceApp(options);
	console.log(
		`${options.packageDir} bundle: ${(summary.bytes / 1e6).toFixed(1)} MB with dependencies, ${summary.files} files from ${summary.packages} workspace packages at ${relative(process.cwd(), options.outdir) || "."}`,
	);
}
