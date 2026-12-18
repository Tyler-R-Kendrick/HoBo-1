import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { it } from "node:test";
import { z } from "zod";
import { workflowDocument } from "../scripts/lib/workflow-job-steps.mts";

const root = resolve(import.meta.dirname, "..");
const packages = join(root, "packages", "internal");

function files(directory: string): string[] {
	return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
		const path = join(directory, entry.name);
		if (entry.isDirectory()) return files(path);
		return entry.isFile() &&
			/\.(?:[cm]?[jt]sx?|proto|cue|wit|json|sql|rs|py|go)$/u.test(entry.name)
			? [path]
			: [];
	});
}

function neutralDirectories(): string[] {
	const workspaces = (directory: string, name?: string) =>
		readdirSync(directory, { withFileTypes: true })
			.filter((entry) => entry.isDirectory())
			.map((entry) =>
				name ? join(directory, entry.name, name) : join(directory, entry.name),
			)
			.filter((path) => existsSync(join(path, "package.json")));
	const core = [
		join(root, "packages", "core"),
		join(root, "packages", "engine"),
		...workspaces(packages, "core"),
		...workspaces(join(packages, "core")),
	];
	const neutral = [
		...core,
		join(packages, "economics", "backend-routing"),
		join(packages, "economics", "broker"),
		join(packages, "economics", "dispatcher"),
		join(packages, "economics", "pricing"),
	];
	return neutral;
}

it("keeps Alchemy references and dependencies outside core and financial policy packages", () => {
	const neutral = neutralDirectories();
	assert.ok(neutral.includes(join(packages, "core", "kernel")));
	assert.ok(neutral.includes(join(packages, "core", "stations")));
	assert.ok(neutral.includes(join(packages, "economics", "backend-routing")));
	assert.ok(neutral.includes(join(packages, "runtime", "core")));
	assert.ok(neutral.includes(join(packages, "data", "core")));
	const references = neutral.flatMap((directory) => {
		const inspected = [
			join(directory, "package.json"),
			...(existsSync(join(directory, "index.ts"))
				? [join(directory, "index.ts")]
				: []),
			...[
				"src",
				"data-models",
				"contracts",
				"wit",
				"patterns",
				"scripts",
			].flatMap((part) => {
				const path = join(directory, part);
				return existsSync(path) ? files(path) : [];
			}),
		];
		return inspected
			.filter((path) => /alchemy/iu.test(readFileSync(path, "utf8")))
			.map((path) => relative(root, path));
	});
	assert.deepEqual(references, []);
});

const dependencySection = z.record(z.string(), z.string()).optional();
const PackageManifest = z.object({
	name: z.string(),
	dependencies: dependencySection,
	optionalDependencies: dependencySection,
	peerDependencies: dependencySection,
});
type Manifest = z.infer<typeof PackageManifest> & { directory?: string };
function readManifest(directory: string): Manifest {
	return PackageManifest.parse(
		JSON.parse(readFileSync(join(directory, "package.json"), "utf8")),
	);
}
function children(directory: string): string[] {
	return readdirSync(directory, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => join(directory, entry.name));
}

function workspaceDirectories(patterns: readonly string[]): string[] {
	return patterns.flatMap((pattern) => {
		if (
			!/^(?!.*(?:^|\/)\.\.(?:\/|$))[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*(?:\/\*)?$/u.test(
				pattern,
			)
		)
			throw new Error(`unsupported workspace pattern: ${pattern}`);
		const directory = join(
			root,
			pattern.endsWith("/*") ? pattern.slice(0, -2) : pattern,
		);
		if (pattern.endsWith("/*"))
			return children(directory).filter((path) =>
				existsSync(join(path, "package.json")),
			);
		if (!existsSync(join(directory, "package.json")))
			throw new Error(`missing workspace package: ${pattern}`);
		return [directory];
	});
}

it("keeps Alchemy out of the transitive production workspace dependency graph", () => {
	const config = workflowDocument(
		readFileSync(join(root, "pnpm-workspace.yaml"), "utf8"),
	);
	const patterns = z.array(z.string()).safeParse(config.packages);
	if (!patterns.success) throw new Error("invalid workspace package patterns");
	const candidates = workspaceDirectories(patterns.data);
	const manifests = new Map<string, Manifest>();
	for (const directory of candidates) {
		const manifest = readManifest(directory);
		if (manifests.has(manifest.name))
			throw new Error(`duplicate workspace package: ${manifest.name}`);
		manifests.set(manifest.name, { ...manifest, directory });
	}
	const roots = neutralDirectories().map(
		(directory) => readManifest(directory).name,
	);
	assert.deepEqual(alchemyPaths(manifests, roots), []);
});

function alchemyPaths(
	manifests: ReadonlyMap<string, Manifest>,
	roots: readonly string[],
): string[] {
	const violations: string[] = [];
	const directories = new Map<string, string>();
	for (const manifest of manifests.values()) {
		if (manifest.directory) {
			const directory = resolve(manifest.directory);
			if (directories.has(directory))
				throw new Error("duplicate workspace directory");
			directories.set(directory, manifest.name);
		}
	}
	for (const rootName of roots) {
		const pending: string[][] = [[rootName]];
		const seen = new Set<string>();
		while (pending.length > 0) {
			const chain = pending.pop();
			if (!chain) throw new Error("missing dependency path");
			const name = chain[chain.length - 1];
			if (!name || seen.has(name)) continue;
			seen.add(name);
			const current = manifests.get(name);
			if (!current) continue;
			for (const section of [
				current.dependencies,
				current.optionalDependencies,
				current.peerDependencies,
			]) {
				for (const [dependency, specification] of Object.entries(
					section ?? {},
				)) {
					const path = [...chain, dependency];
					if (/alchemy/iu.test(dependency) || /alchemy/iu.test(specification)) {
						violations.push(path.join(" -> "));
						continue;
					}
					const local = /^(?:file|link|workspace):(\.{1,2}\/.*|\/.*)$/u.exec(
						specification,
					)?.[1];
					if (local) {
						const target = current.directory
							? directories.get(resolve(current.directory, local))
							: undefined;
						if (!target)
							violations.push(
								[...path, "unresolved local dependency"].join(" -> "),
							);
						else pending.push([...path, target]);
						continue;
					}
					if (manifests.has(dependency)) {
						pending.push(path);
						continue;
					}
					const alias =
						/^(?:npm|workspace):(@[^/]+\/[^@]+|[^@]+)(?:@[^@]+)?$/u.exec(
							specification,
						)?.[1];
					if (alias && manifests.has(alias)) pending.push([...path, alias]);
				}
			}
		}
	}
	return violations;
}

it("detects direct and aliased transitive provider dependencies through cycles", () => {
	const manifests = new Map<string, Manifest>([
		[
			"core",
			{
				name: "core",
				dependencies: { adapterAlias: "npm:adapter" },
				peerDependencies: { "@alchemy.run/aws": "1" },
			},
		],
		[
			"adapter",
			{
				name: "adapter",
				dependencies: { core: "workspace:*", disguised: "npm:alchemy@2" },
				peerDependencies: { disguised: "1" },
			},
		],
	]);
	assert.deepEqual(alchemyPaths(manifests, ["core"]).sort(), [
		"core -> @alchemy.run/aws",
		"core -> adapterAlias -> adapter -> disguised",
	]);
});

it("follows local path aliases and refuses unresolved local dependencies", () => {
	const manifests = new Map<string, Manifest>([
		[
			"core",
			{
				name: "core",
				directory: "/workspace/demo/core",
				dependencies: { local: "file:../adapter", missing: "link:../missing" },
			},
		],
		[
			"adapter",
			{
				name: "adapter",
				directory: "/workspace/demo/adapter",
				dependencies: { disguised: "npm:alchemy@2" },
			},
		],
	]);
	assert.deepEqual(alchemyPaths(manifests, ["core"]).sort(), [
		"core -> local -> adapter -> disguised",
		"core -> missing -> unresolved local dependency",
	]);
});

it("rejects workspace patterns it cannot inspect", () => {
	assert.throws(
		() => workspaceDirectories(["../outside"]),
		/unsupported workspace pattern/,
	);
	assert.throws(
		() => workspaceDirectories(["packages/**"]),
		/unsupported workspace pattern/,
	);
});
