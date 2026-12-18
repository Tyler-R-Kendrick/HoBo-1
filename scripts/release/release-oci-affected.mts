#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { join, posix } from "node:path";
import process from "node:process";
import {
	importerClosure,
	type Lockfile,
	parseLockfile,
} from "../lib/pnpm-lockfile.mts";
import type { ReleaseOciManifest } from "../lib/release-oci-contract.mts";
import { OCI_IMAGES_MANIFEST } from "../lib/release-oci-contract.mts";
import { RELEASE_OCI_STAGE_SPECS } from "./stage-release-oci-app.mts";

const RELEASE_IMAGE_ORDER = [
	"hobo-sdk",
	"hobo-codegen",
	"hobo-cli",
	"hobo-mcp",
	"hobo-wasm-toolchain",
	"hobo-ci-serve",
	"hobo-site",
] as const;

const RELEASE_BUILD_INPUTS = [
	"scripts/release/build-release-oci-image.mts",
	"scripts/release/assemble-release-image.mts",
	"scripts/release/oci-assemble.mts",
	"scripts/lib/release-oci-disk-guard.mts",
	"scripts/lib/runner-job-disk-prune.mts",
	"scripts/ci/runner-job-disk-prune.mts",
	"scripts/release/stage-release-oci-app.mts",
	"scripts/release/stage-sdk-artifacts.mts",
	"scripts/release/sdk-artifact-manifest.mts",
	"scripts/lib/release-oci-contract.mts",
	"scripts/lib/ci-runner-contract.mts",
	"scripts/lib/turbo-concurrency.ts",
	"tsconfig.base.json",
	"pnpm-workspace.yaml",
	".npmrc",
	"mise.toml",
	"mise.lock",
	"deploy/release/images/hobo-runtime/",
	"scripts/release/build-release-runtime-image.mts",
	"scripts/release/bundle-workspace-app.mts",
] as const;

const EXTRA_INPUTS = new Map<string, readonly string[]>([
	[
		"hobo-sdk",
		[
			"deploy/release/npm-scope-map.json",
			"scripts/release/npm-publish-scope.mts",
			"scripts/release/bundle-distribution.mts",
			"scripts/release/sdk-package-list.mts",
			"scripts/release/distributions.mts",
			"scripts/release/verify-cli-sdk-artifacts.mts",
			"scripts/release/cli-sdk-acceptance-child.mts",
			"scripts/release/financial-sdk-acceptance-child.mts",
			"scripts/release/iac-sdk-acceptance-child.mts",
			"scripts/release/fixtures/financial-sdk-scenario.json",
			"scripts/ci/vendor-runtime-grounding.mts",
		],
	],
	[
		"hobo-site",
		[
			"examples/try-site/",
			"examples/browser-runtime/",
			"packages/internal/runtime/core/",
			"packages/internal/runtime/wasm/",
		],
	],
]);

const EXTRA_BUILD_INPUTS = new Set([...EXTRA_INPUTS.values()].flat());

const BUILT_FROM = new Map([
	["hobo-cli", "hobo-sdk"],
	["hobo-mcp", "hobo-cli"],
]);

export type RepoTree = {
	readonly files: ReadonlyMap<string, string>;
	readonly gitlinks: ReadonlyMap<string, string>;
	read(paths: readonly string[]): ReadonlyMap<string, string>;
};

type TurboTask = { inputs?: string[] };
type TurboJson = {
	globalDependencies?: string[];
	globalEnv?: string[];
	envMode?: string;
	tasks?: Record<string, TurboTask>;
};

function sha256(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

const gitTreeCache = new Map<string, RepoTree>();

export function clearReleaseOciGitTreeCache(): void {
	gitTreeCache.clear();
}

const lockfileParseCache = new Map<string, Lockfile>();

function parseLockfileCached(text: string): Lockfile {
	const key = sha256(text);
	const cached = lockfileParseCache.get(key);
	if (cached) return cached;
	const parsed = parseLockfile(text);
	lockfileParseCache.set(key, parsed);
	return parsed;
}

function snapshotKey(name: string, version: string): string {
	const bare = version.split("(")[0] ?? version;
	return bare.includes("@") ? version : `${name}@${version}`;
}

function packageKey(snapshot: string): string {
	const peer = snapshot.indexOf("(");
	return peer === -1 ? snapshot : snapshot.slice(0, peer);
}

export function lockfileSlice(
	lockfile: Lockfile,
	importers: Iterable<string>,
): string {
	const dirs = [...importers].sort();
	const reached = new Set<string>();
	const queue: string[] = [];
	for (const dir of dirs)
		for (const [name, version] of lockfile.importers.get(dir)?.deps ?? [])
			queue.push(snapshotKey(name, version));
	for (let key = queue.pop(); key !== undefined; key = queue.pop()) {
		if (reached.has(key)) continue;
		reached.add(key);
		for (const [name, version] of lockfile.snapshots.get(key)?.deps ?? [])
			if (!version.startsWith("link:")) queue.push(snapshotKey(name, version));
	}
	const keys = [...reached].sort();
	return [
		lockfile.settings,
		...dirs.map(
			(dir) => lockfile.importers.get(dir)?.block ?? `${dir}: absent`,
		),
		...keys.map(
			(key) => lockfile.snapshots.get(key)?.block ?? `${key}: absent`,
		),
		...[...new Set(keys.map(packageKey))].map(
			(key) => lockfile.packages.get(key) ?? `${key}: absent`,
		),
	].join("\n");
}

export function globToRegExp(glob: string): RegExp {
	let source = "";
	for (let index = 0; index < glob.length; index++) {
		const char = glob[index];
		if (char === "*" && glob[index + 1] === "*") {
			const dirs = glob[index + 2] === "/";
			source += dirs ? "(?:.*/)?" : ".*";
			index += dirs ? 2 : 1;
		} else if (char === "*") source += "[^/]*";
		else if (char === "?") source += "[^/]";
		else source += (char ?? "").replace(/[.+^${}()|[\]\\]/g, "\\$&");
	}
	return new RegExp(`^${source}$`);
}

const compiledGlobs = new Map<string, RegExp>();

function compiledGlob(glob: string): RegExp {
	let pattern = compiledGlobs.get(glob);
	if (!pattern) {
		pattern = globToRegExp(glob);
		compiledGlobs.set(glob, pattern);
	}
	return pattern;
}

export function isBuildInput(
	file: string,
	inputs: readonly string[] | undefined,
): boolean {
	if (!inputs) return true;
	const included = inputs.some(
		(input) =>
			input === "$TURBO_DEFAULT$" ||
			(!input.startsWith("!") && compiledGlob(input).test(file)),
	);
	return (
		included &&
		!inputs.some(
			(input) =>
				input.startsWith("!") && compiledGlob(input.slice(1)).test(file),
		)
	);
}

function parseJson<T>(text: string | undefined, path: string): T | undefined {
	if (text === undefined) return undefined;
	try {
		// SAFETY: repo-owned JSON; every field read below is optional and checked at use.
		return JSON.parse(text) as T;
	} catch (error) {
		throw new Error(
			`${path}: ${error instanceof Error ? error.message : error}`,
		);
	}
}

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
type RootPackageJson = { packageManager?: string; pnpm?: Json; engines?: Json };

export function isReleaseOciLayerNoise(path: string): boolean {
	if (path.endsWith(".md")) return true;
	if (path.includes("/test/") || path.endsWith(".test.ts")) return true;
	if (path.startsWith("docs/")) return true;
	if (path.startsWith("scripts/test/")) return true;
	// SAFETY: RELEASE_BUILD_INPUTS is a const string tuple; Array.includes requires readonly string[] to accept a general path.
	const layerScripts = RELEASE_BUILD_INPUTS as readonly string[];
	const declaredExtra = EXTRA_BUILD_INPUTS.has(path);
	if (
		path.startsWith("scripts/ci/") &&
		!layerScripts.includes(path) &&
		!declaredExtra
	)
		return true;
	if (
		path.startsWith("scripts/lib/") &&
		!layerScripts.includes(path) &&
		!declaredExtra
	)
		return true;
	return false;
}

function pathInputs(tree: RepoTree, inputs: readonly string[]): string[] {
	const lines: string[] = [];
	for (const input of [...inputs].sort()) {
		if (input.endsWith("/")) {
			for (const [path, oid] of tree.files)
				if (path.startsWith(input) && !isReleaseOciLayerNoise(path))
					lines.push(`${path} ${oid}`);
			for (const [path, oid] of tree.gitlinks)
				if (path.startsWith(input) && !isReleaseOciLayerNoise(path))
					lines.push(`${path} commit ${oid}`);
		} else if (!isReleaseOciLayerNoise(input)) {
			lines.push(`${input} ${tree.files.get(input) ?? "absent"}`);
		}
	}
	return lines.sort();
}

export type ImageInputs = {
	readonly layer: string;
	readonly packages: string;
	readonly lockfile: string;
	readonly from: string;
};

const sdkListPaths = [
	"scripts/release/sdk-package-list.mts",
	"scripts/ci/sdk-package-list.mts",
	"scripts/ci/stage-sdk-artifacts.mts",
] as const;

function revisionSdkPackages(roots: ReadonlyMap<string, string>): string[] {
	const path = sdkListPaths.find((candidate) => roots.has(candidate));
	if (!path)
		throw new Error(
			"release image hobo-sdk: this revision has no SDK package list",
		);
	const source = roots
		.get(path)
		?.replace(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/gu, "");
	const entries = source?.match(
		/\bexport\s+const\s+SDK_PACKAGES\s*=\s*\[([^\]]*)\]/u,
	)?.[1];
	if (!entries)
		throw new Error(
			`release image hobo-sdk: expected an explicit SDK package list in ${path}`,
		);
	const names = new Set<string>();
	for (const entry of entries.trim().replace(/,$/u, "").split(",")) {
		const name =
			/^(["'])(@hobo\/[a-z0-9-]+|@hobo-labs\/(?:core|engine|sdk|platform-sdk))\1$/u.exec(
				entry.trim(),
			)?.[2];
		if (!name || names.has(name))
			throw new Error(
				`release image hobo-sdk: invalid or duplicate SDK package in ${path}`,
			);
		names.add(name);
	}
	return [...names];
}

function imagePackages(
	id: string,
	roots: ReadonlyMap<string, string>,
): readonly string[] {
	const spec = Object.entries(RELEASE_OCI_STAGE_SPECS).find(
		([key]) => key === id,
	)?.[1];
	if (!spec) throw new Error(`release image ${id} has no stage spec`);
	switch (spec.kind) {
		case "deploy":
			return [spec.packageName];
		case "plugin":
			return [...new Set(spec.plugins.map((plugin) => plugin.packageName))];
		case "sdk":
			return revisionSdkPackages(roots);
		case "site":
			return ["@hobo/site"];
		case "mcp":
			return [];
	}
}

export function imageInputs(
	tree: RepoTree,
	packagesOf?: (id: string) => readonly string[],
): Map<string, ImageInputs> {
	const roots = tree.read([
		...sdkListPaths,
		"pnpm-lock.yaml",
		"package.json",
		"turbo.json",
		OCI_IMAGES_MANIFEST,
	]);
	const manifest = parseJson<ReleaseOciManifest>(
		roots.get(OCI_IMAGES_MANIFEST),
		OCI_IMAGES_MANIFEST,
	);
	if (!manifest) return new Map();
	const lockfile = parseLockfileCached(roots.get("pnpm-lock.yaml") ?? "");
	const turbo =
		parseJson<TurboJson>(roots.get("turbo.json"), "turbo.json") ?? {};
	const rootPackage = parseJson<RootPackageJson>(
		roots.get("package.json"),
		"package.json",
	);
	const buildTasks = Object.fromEntries(
		Object.entries(turbo.tasks ?? {}).filter(
			([name]) => name === "build" || name.endsWith("#build"),
		),
	);
	const shared = JSON.stringify({
		packageJson: {
			packageManager: rootPackage?.packageManager,
			pnpm: rootPackage?.pnpm,
			engines: rootPackage?.engines,
		},
		turbo: {
			globalDependencies: turbo.globalDependencies,
			globalEnv: turbo.globalEnv,
			envMode: turbo.envMode,
			buildTasks,
		},
		manifest: { ...manifest, images: undefined },
	});

	const dirs = [...lockfile.importers.keys()].filter((dir) => dir !== ".");
	const manifests = tree.read(dirs.map((dir) => `${dir}/package.json`));
	const dirByName = new Map<string, string>();
	const nameByDir = new Map<string, string>();
	for (const dir of dirs) {
		const name = parseJson<{ name?: string }>(
			manifests.get(`${dir}/package.json`),
			`${dir}/package.json`,
		)?.name;
		if (name) {
			dirByName.set(name, dir);
			nameByDir.set(dir, name);
		}
	}

	const neededDirs = new Set<string>();
	const imageClosures = new Map<
		(typeof manifest.images)[number],
		Set<string>
	>();
	for (const image of manifest.images) {
		const rootDirs = (
			packagesOf?.(image.id) ?? imagePackages(image.id, roots)
		).map((name) => {
			const dir = dirByName.get(name);
			if (!dir)
				throw new Error(
					`release image ${image.id}: ${name} is not a pnpm-lock.yaml importer`,
				);
			return dir;
		});
		const closure = importerClosure(lockfile, [".", ...rootDirs]);
		imageClosures.set(image, closure);
		for (const dir of closure) if (dir !== ".") neededDirs.add(dir);
	}

	const filesByDir = new Map<string, [string, string][]>();
	for (const [path, oid] of tree.files) {
		for (let dir = posix.dirname(path); dir !== "."; dir = posix.dirname(dir)) {
			if (!neededDirs.has(dir) || !lockfile.importers.has(dir)) continue;
			const list = filesByDir.get(dir) ?? [];
			list.push([path, oid]);
			filesByDir.set(dir, list);
			break;
		}
	}

	function packageFiles(dir: string): string[] {
		const name = nameByDir.get(dir);
		const task = (name && turbo.tasks?.[`${name}#build`]) || turbo.tasks?.build;
		const files = (filesByDir.get(dir) ?? [])
			.filter(([path]) =>
				isBuildInput(path.slice(dir.length + 1), task?.inputs),
			)
			.map(([path, oid]) => `${path} ${oid}`)
			.sort();
		for (const [path, oid] of tree.gitlinks)
			if (dir === path || dir.startsWith(`${path}/`))
				files.push(`${dir} in ${path} commit ${oid}`);
		return files;
	}

	const inputs = new Map<string, ImageInputs>();
	for (const [image, closure] of imageClosures) {
		const packageDirs = [...closure].filter((dir) => dir !== ".").sort();
		inputs.set(image.id, {
			layer: sha256(
				[
					shared,
					JSON.stringify(image),
					...pathInputs(tree, [
						`${posix.dirname(image.dockerfile)}/`,
						...RELEASE_BUILD_INPUTS,
						...(EXTRA_INPUTS.get(image.id) ?? []),
					]),
				].join("\n"),
			),
			packages: sha256(packageDirs.flatMap(packageFiles).join("\n")),
			lockfile: sha256(lockfileSlice(lockfile, closure)),
			from: BUILT_FROM.get(image.id) ?? "",
		});
	}
	return inputs;
}

export function imageKey(
	inputs: ReadonlyMap<string, ImageInputs>,
	id: string,
): string | undefined {
	const own = inputs.get(id);
	if (!own) return undefined;
	const from = own.from ? imageKey(inputs, own.from) : "";
	return sha256(JSON.stringify({ ...own, from }));
}

export function orderedImageIds(ids: Iterable<string>): string[] {
	const all = [...ids];
	return [
		...RELEASE_IMAGE_ORDER.filter((id) => all.includes(id)),
		// SAFETY: Readonly widening preserves the tuple while allowing arbitrary manifest ids.
		...all.filter(
			(id) => !(RELEASE_IMAGE_ORDER as readonly string[]).includes(id),
		),
	];
}

export function releaseOciShard(
	ids: readonly string[],
	index: number,
	count: number,
): string[] {
	if (
		!Number.isSafeInteger(count) ||
		!Number.isSafeInteger(index) ||
		index < 0 ||
		index >= count
	)
		throw new Error(`invalid release OCI shard ${index}/${count}`);
	const chain = new Set(["hobo-sdk", "hobo-cli", "hobo-mcp"]);
	const ordered = orderedImageIds(new Set(ids));
	const units = ordered.filter((id) => !chain.has(id)).map((id) => [id]);
	const selectedChain = ordered.filter((id) => chain.has(id));
	if (selectedChain.length === 0 || count === 1)
		return units
			.filter((_, ordinal) => ordinal % count === index)
			.flat()
			.concat(selectedChain);
	if (index === count - 1) return selectedChain;
	return units.filter((_, ordinal) => ordinal % (count - 1) === index).flat();
}

export type AffectedImage = { readonly id: string; readonly changed: string[] };

export function affectedReleaseOciImages(
	base: ReadonlyMap<string, ImageInputs>,
	head: ReadonlyMap<string, ImageInputs>,
): AffectedImage[] {
	const affected: AffectedImage[] = [];
	for (const id of orderedImageIds(head.keys())) {
		if (imageKey(base, id) === imageKey(head, id)) continue;
		const before = base.get(id);
		const after = head.get(id);
		const changed = before
			? (["layer", "packages", "lockfile"] as const).filter(
					(group) => before[group] !== after?.[group],
				)
			: ["new image"];
		const from = after?.from;
		if (from && imageKey(base, from) !== imageKey(head, from))
			changed.push(`depends on ${from}`);
		affected.push({ id, changed });
	}
	return affected;
}

function git(args: readonly string[], cwd: string, input?: string): Buffer {
	return execFileSync("git", args, {
		cwd,
		input,
		maxBuffer: 1 << 30,
		stdio: ["pipe", "pipe", "inherit"],
	});
}

type LsTreeMaps = {
	files: Map<string, string>;
	gitlinks: Map<string, string>;
};

function lsTreeRecords(
	rev: string,
	cwd: string,
	pathspecs: readonly string[],
): LsTreeMaps {
	const files = new Map<string, string>();
	const gitlinks = new Map<string, string>();
	if (pathspecs.length === 0) return { files, gitlinks };
	const args = ["ls-tree", "-r", "-z", "--full-tree", rev, "--", ...pathspecs];
	for (const record of git(args, cwd).toString("utf8").split("\0")) {
		const match = /^\d+ (blob|commit) ([0-9a-f]+)\t(.+)$/s.exec(record);
		if (match?.[1] === "blob" && match[3]) files.set(match[3], match[2] ?? "");
		else if (match?.[1] === "commit" && match[3])
			gitlinks.set(match[3], match[2] ?? "");
	}
	return { files, gitlinks };
}

const RELEASE_INPUT_PATHSPECS = [
	"packages/",
	"apps/",
	"tools/",
	"examples/",
	"external/",
	"deploy/",
	"scripts/",
	"mise.toml",
	"mise.lock",
	"tsconfig.base.json",
	"pnpm-workspace.yaml",
	".npmrc",
	"package.json",
	"pnpm-lock.yaml",
	"turbo.json",
	OCI_IMAGES_MANIFEST,
] as const;

export function releaseOciInputSparseCones(): readonly string[] {
	return Object.freeze(
		RELEASE_INPUT_PATHSPECS.filter((pathspec) => pathspec.endsWith("/")).map(
			(pathspec) => pathspec.slice(0, -1),
		),
	);
}

const TAR_BLOCK_SIZE = 512;

function tarString(header: Buffer, offset: number, length: number): string {
	return header
		.subarray(offset, offset + length)
		.toString("utf8")
		.replace(/\0.*$/s, "");
}

function paxValue(data: Buffer, key: string): string | undefined {
	let offset = 0;
	while (offset < data.length) {
		const space = data.indexOf(32, offset);
		const length = Number(data.toString("ascii", offset, space));
		if (
			!Number.isInteger(length) ||
			length <= 0 ||
			offset + length > data.length
		)
			throw new Error("git archive: malformed pax header");
		const record = data.subarray(space + 1, offset + length);
		const equals = record.indexOf(61);
		if (record.subarray(0, equals).toString("utf8") === key)
			return record.subarray(equals + 1, record.length - 1).toString("utf8");
		offset += length;
	}
	return undefined;
}

function parseTarFiles(archive: Buffer): Map<string, string> {
	const files = new Map<string, string>();
	let extendedPath: string | undefined;
	let longPath: string | undefined;
	for (let offset = 0; offset + TAR_BLOCK_SIZE <= archive.length; ) {
		const header = archive.subarray(offset, offset + TAR_BLOCK_SIZE);
		if (header.every((byte) => byte === 0)) break;
		const sizeText = tarString(header, 124, 12).trim();
		const size = sizeText ? Number.parseInt(sizeText, 8) : 0;
		if (!Number.isInteger(size) || size < 0)
			throw new Error(`git archive: invalid tar entry size ${sizeText}`);
		const dataStart = offset + TAR_BLOCK_SIZE;
		const dataEnd = dataStart + size;
		if (dataEnd > archive.length)
			throw new Error("git archive: truncated tar entry");
		const data = archive.subarray(dataStart, dataEnd);
		const type = String.fromCharCode(header[156] ?? 0);
		if (type === "x") {
			extendedPath = paxValue(data, "path");
		} else if (type === "L") {
			longPath = data.toString("utf8").replace(/\0$/, "");
		} else if (type !== "g") {
			const prefix = tarString(header, 345, 155);
			const name = tarString(header, 0, 100);
			const path =
				extendedPath ?? longPath ?? (prefix ? `${prefix}/${name}` : name);
			if (type === "0" || type === "\0" || type === "2")
				files.set(
					path,
					type === "2" ? tarString(header, 157, 200) : data.toString("utf8"),
				);
			extendedPath = undefined;
			longPath = undefined;
		}
		offset = dataStart + Math.ceil(size / TAR_BLOCK_SIZE) * TAR_BLOCK_SIZE;
	}
	return files;
}

function readGitArchive(
	rev: string,
	cwd: string,
	paths: readonly string[],
): Map<string, string> {
	const archived = parseTarFiles(
		git(["archive", "--format=tar", rev, "--", ...paths], cwd),
	);
	const contents = new Map<string, string>();
	for (const path of paths) {
		const text = archived.get(path);
		if (text === undefined)
			throw new Error(`git archive: missing ${path} at ${rev}`);
		contents.set(path, text);
	}
	return contents;
}

export function releaseInputGitTree(rev: string, cwd: string): RepoTree {
	const cacheKey = `${cwd}\0${rev}\0release-inputs`;
	const cached = gitTreeCache.get(cacheKey);
	if (cached) return cached;
	const { files, gitlinks } = lsTreeRecords(rev, cwd, RELEASE_INPUT_PATHSPECS);
	const tree: RepoTree = {
		files,
		gitlinks,
		read(paths) {
			const wanted = paths.filter((path) => files.has(path));
			return wanted.length === 0
				? new Map<string, string>()
				: readGitArchive(rev, cwd, wanted);
		},
	};
	gitTreeCache.set(cacheKey, tree);
	return tree;
}

export function gitTree(rev: string, cwd: string): RepoTree {
	const cacheKey = `${cwd}\0${rev}`;
	const cached = gitTreeCache.get(cacheKey);
	if (cached) return cached;
	const files = new Map<string, string>();
	const gitlinks = new Map<string, string>();
	for (const record of git(["ls-tree", "-r", "-z", "--full-tree", rev], cwd)
		.toString("utf8")
		.split("\0")) {
		const match = /^\d+ (blob|commit) ([0-9a-f]+)\t(.+)$/s.exec(record);
		if (match?.[1] === "blob" && match[3]) files.set(match[3], match[2] ?? "");
		else if (match?.[1] === "commit" && match[3])
			gitlinks.set(match[3], match[2] ?? "");
	}
	const tree: RepoTree = {
		files,
		gitlinks,
		read(paths) {
			const wanted = paths.filter((path) => files.has(path));
			const contents = new Map<string, string>();
			if (wanted.length === 0) return contents;
			const output = git(
				["cat-file", "--batch"],
				cwd,
				`${wanted.map((path) => files.get(path)).join("\n")}\n`,
			);
			let offset = 0;
			for (const path of wanted) {
				const newline = output.indexOf(10, offset);
				const header = output.subarray(offset, newline).toString("utf8");
				const size = Number(header.split(" ")[2]);
				if (!Number.isInteger(size))
					throw new Error(
						`git cat-file: unexpected header ${header} for ${path}`,
					);
				contents.set(
					path,
					output.subarray(newline + 1, newline + 1 + size).toString("utf8"),
				);
				offset = newline + 1 + size + 1;
			}
			return contents;
		},
	};
	gitTreeCache.set(cacheKey, tree);
	return tree;
}

function listFlag(
	argv: readonly string[],
	flag: string,
): Set<string> | undefined {
	const value = argv.find((arg) => arg.startsWith(`${flag}=`));
	return value ? new Set(value.slice(flag.length + 1).split(",")) : undefined;
}

function main(): void {
	const root = join(import.meta.dirname, "..", "..");
	const argv = process.argv.slice(2);
	const shard = argv.find((arg) => arg.startsWith("--shard="));
	const only = listFlag(argv, "--only");
	const exclude = listFlag(argv, "--exclude") ?? new Set<string>();
	const headRev = process.env.HOBO_CHECK_HEAD ?? "HEAD";
	const head = imageInputs(releaseInputGitTree(headRev, root));
	let affected: AffectedImage[];
	if (argv.includes("--all")) {
		affected = orderedImageIds(head.keys()).map((id) => ({
			id,
			changed: ["--all"],
		}));
	} else {
		const base = git(
			["merge-base", process.env.HOBO_CHECK_BASE ?? "origin/main", headRev],
			root,
		)
			.toString("utf8")
			.trim();
		affected = affectedReleaseOciImages(
			imageInputs(releaseInputGitTree(base, root)),
			head,
		);
	}
	const selected = affected.filter(
		({ id }) => (!only || only.has(id)) && !exclude.has(id),
	);
	if (argv.includes("--explain"))
		for (const { id, changed } of affected)
			process.stderr.write(
				`${id}: ${changed.join(", ")}${selected.some((image) => image.id === id) ? "" : " (filtered out)"}\n`,
			);
	const ids = selected.map(({ id }) => id);
	if (shard !== undefined) {
		const match = /^--shard=(\d+)\/(\d+)$/u.exec(shard);
		if (!match) throw new Error(`invalid release OCI shard ${shard}`);
		process.stdout.write(
			`${releaseOciShard(ids, Number(match[1]), Number(match[2])).join(" ")}\n`,
		);
		return;
	}
	process.stdout.write(`${JSON.stringify(ids)}\n`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
	main();
}
