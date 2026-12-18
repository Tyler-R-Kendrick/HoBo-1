import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";
import { z } from "zod";
import { packageDirsByName } from "../lib/workspace-packages.mts";
import { packageName, WORKER_ENTRIES } from "./bundle-workspace-app.mts";
import { type Distribution, distributions } from "./distributions.mts";
import { loadNpmScopeMap } from "./npm-publish-scope.mts";

type Table = Record<string, string>;
type Export = { types: string; default: string };
const exportTarget = z.union([
	z.string().transform((path) => ({ types: path, default: path })),
	z
		.object({
			types: z.string().optional(),
			default: z.string().optional(),
			import: z.string().optional(),
		})
		.transform((value) => ({
			types: value.types,
			default: value.default ?? value.import,
		})),
]);
const stringTable = z.record(z.string(), z.string());
const workspaceManifest = z.object({
	name: z.string(),
	exports: z.record(z.string(), exportTarget),
	bin: stringTable.optional(),
	peerDependencies: stringTable.optional(),
});
type Package = z.infer<typeof workspaceManifest>;
type Origin = { path: string; license: string };
const hash = (bytes: string | Buffer) =>
	createHash("sha256").update(bytes).digest("hex");
const local = (from: string, to: string) => {
	const spec = relative(dirname(from), to).replace(/\.d\.ts$/u, ".js");
	return spec.startsWith(".") ? spec : "./" + spec;
};

export function bundleDistributions(
	root: string,
	staging: string,
	version: string,
) {
	const dirs = packageDirsByName(root);
	const scope = loadNpmScopeMap();
	const revision = (path: string) =>
		execFileSync("git", ["-C", path, "rev-parse", "HEAD"], {
			encoding: "utf8",
		}).trim();
	const revisions = {
		hobo: revision(root),
		tsAutocode: revision(join(root, "external/ts-autocode")),
	};
	const manifests = new Map<string, Package>();
	function workspace(name: string) {
		const dir = dirs.get(name);
		if (!dir) throw new Error("Unknown workspace " + name);
		if (!manifests.has(name))
			manifests.set(
				name,
				workspaceManifest.parse(
					JSON.parse(readFileSync(join(root, dir, "package.json"), "utf8")),
				),
			);
		const pkg = manifests.get(name);
		if (!pkg || pkg.name !== name)
			throw new Error("Workspace manifest mismatch " + name);
		return { dir, pkg };
	}
	const mainLicense = hash(readFileSync(join(root, "LICENSE")));
	const prior = new Map<string, string>();
	function assemble(distribution: Distribution) {
		const workspaceName = distribution.workspace;
		const name = scope.packages[workspaceName];
		if (name !== "@hobo-labs/" + distribution.name)
			throw new Error("Incorrect distribution mapping for " + workspaceName);
		const pkgDir = resolve(staging, distribution.name);
		const dependencies: Table = {},
			peerDependencies: Table = {},
			bin: Table = {};
		const exports: Record<string, Export | string> = {};
		const packages: Record<string, Origin> = {},
			declarationPackages: Record<string, Origin> = {};
		const sourceHashes: Table = {},
			declarationSources: Table = {},
			outputs: Table = {},
			assets: Table = {};
		const seen = new Set<string>();
		function emit(path: string, data: string | Buffer) {
			const dest = join(pkgDir, path);
			mkdirSync(dirname(dest), { recursive: true });
			writeFileSync(dest, data);
			if (path.startsWith("dist/")) outputs[path] = hash(data);
		}
		function locate(spec: string, types: boolean) {
			const owner = packageName(spec);
			const { dir, pkg } = workspace(owner);
			const sub = "." + spec.slice(owner.length);
			const entry = pkg.exports?.[sub];
			if (!entry) throw new Error("Missing workspace export " + spec);
			const target = types ? entry.types : entry.default;
			if (!target) throw new Error("Missing workspace target " + spec);
			return { owner, path: join(dir, target) };
		}
		function vendor(spec: string, owner: string) {
			if (isBuiltin(spec)) return spec;
			const dep = packageName(spec);
			const { pkg, dir } = workspace(owner);
			const peer = pkg.peerDependencies?.[dep];
			if (peer && !dep.startsWith("@alchemy.run/") && !dependencies[dep]) {
				peerDependencies[dep] = peer;
				return spec;
			}
			const file = [dir, ""]
				.map((base) => join(root, base, "node_modules", dep, "package.json"))
				.find((f) => existsSync(f));
			if (!file) throw new Error("Missing dependency " + dep + " of " + owner);
			const installed: string = JSON.parse(readFileSync(file, "utf8")).version;
			if (["@agentv/core", "vitest", "@pulumi/pulumi"].includes(dep)) {
				peerDependencies[dep] = installed;
				return spec;
			}
			if (
				owner.startsWith("ts-autocode-") &&
				["typescript", "effect"].includes(dep)
			) {
				dependencies[dep + "-autocode"] = "npm:" + dep + "@" + installed;
				return dep + "-autocode" + spec.slice(dep.length);
			}
			if (dependencies[dep] && dependencies[dep] !== installed) {
				const alias = dep + "-" + installed;
				dependencies[alias] = "npm:" + dep + "@" + installed;
				return alias + spec.slice(dep.length);
			}
			dependencies[dep] = installed;
			delete peerDependencies[dep];
			return spec;
		}
		function visit(owner: string, path: string): string {
			const { dir } = workspace(owner);
			if (!path.startsWith(dir + "/"))
				throw new Error("Import outside workspace " + path);
			const out = "dist/" + path;
			if (seen.has(path)) return out;
			seen.add(path);
			const types = path.endsWith(".d.ts");
			const source = existsSync(join(root, path))
				? path
				: path.replace("/dist/generated/", "/src/generated/");
			const code = readFileSync(join(root, source), "utf8");
			const origins = types ? declarationPackages : packages;
			if (!origins[owner]) {
				const license = existsSync(join(root, dir, "LICENSE"))
					? join(dir, "LICENSE")
					: dir.startsWith("external/")
						? "external/ts-autocode/LICENSE"
						: "LICENSE";
				const bytes = readFileSync(join(root, license));
				const digest = hash(bytes);
				origins[owner] = { path: dir, license: digest };
				if (digest !== mainLicense) emit("licenses/" + digest + ".txt", bytes);
			}
			(types ? declarationSources : sourceHashes)[source] = hash(code);
			let result = code;
			for (const { fileName: spec, pos, end } of ts
				.preProcessFile(code, true, true)
				.importedFiles.reverse()) {
				let target: string;
				if (spec.startsWith(".")) {
					const ref = join(dirname(path), spec).replace(
						"apps/cd/src/continuity.js",
						"apps/cd/dist/continuity.js",
					);
					target = local(
						out,
						visit(owner, types ? ref.replace(/\.js$/u, ".d.ts") : ref),
					);
				} else if (prior.has(spec)) {
					target = prior.get(spec) ?? spec;
					dependencies[packageName(target)] = version;
				} else if (dirs.has(packageName(spec))) {
					const ref = locate(spec, types);
					const sourceDiscovery =
						owner === "@hobo/codegen" &&
						spec === "ts-autocode-training" &&
						path.endsWith("/trainables.js");
					const targetPath = sourceDiscovery
						? join(dirname(ref.path), "source.js")
						: ref.path;
					target = local(out, visit(ref.owner, targetPath));
				} else {
					target = vendor(spec, owner);
					if (target === spec) continue;
				}
				if (code.slice(pos + 1, end + 1) !== spec)
					throw new Error("Invalid import range " + path);
				result = result.slice(0, pos + 1) + target + result.slice(end + 1);
			}
			if (types && /\bNodeJS\.|\bBuffer\b|["']node:/u.test(result)) {
				vendor("@types/node", owner);
				result = '/// <reference types="node" />\n' + result;
			}
			emit(out, result);
			return out;
		}
		function entry(spec: string, types: boolean) {
			const ref = locate(spec, types);
			return "./" + visit(ref.owner, ref.path);
		}
		const facade = ["core", "sdk", "platform-sdk", "engine"].includes(
			distribution.name,
		);
		const sources = facade
			? Object.keys(workspace(name).pkg.exports)
					.filter((sub) => sub !== "./package.json")
					.map((sub) => [sub, name + sub.slice(1)] as const)
			: Object.entries(distribution.entries);
		for (const [sub, spec] of sources) {
			exports[sub] = { types: entry(spec, true), default: entry(spec, false) };
		}
		for (const sub of Object.keys(distribution.entries)) {
			if (!exports[sub])
				throw new Error("Missing public entry point " + name + sub.slice(1));
		}
		const { dir, pkg } = workspace(workspaceName);
		for (const [command, file] of Object.entries(
			workspace("@hobo/cli").pkg.bin ?? {},
		)) {
			if (distribution.name === (command === "hobo-mcp" ? "mcp" : "cli"))
				bin[command] =
					"./" + visit("@hobo/cli", join(workspace("@hobo/cli").dir, file));
		}
		if (distribution.name === "cli" && bin["hobo"])
			exports["./bin"] = bin["hobo"];
		if (distribution.name === "ci" || distribution.name === "cd") {
			for (const [command, file] of Object.entries(pkg.bin ?? {}))
				bin[command] = "./" + visit(workspaceName, join(dir, file));
			dependencies["@hobo-labs/cli"] = version;
			if (distribution.name === "ci") {
				visit("@hobo/relay", "apps/relay/src/bindle.ts");
				emit(
					"dist/apps/ci/src/bindle.ts",
					'export {default} from "../../relay/src/bindle.ts";\n',
				);
			} else visit(workspaceName, join(dir, "src/bindle.ts"));
		}
		for (const worker of WORKER_ENTRIES) {
			const owner = Object.entries(packages).find(([, origin]) =>
				worker.startsWith(origin.path + "/"),
			);
			if (owner) visit(owner[0], worker);
		}
		if (packages["@hobo/patterns"]) {
			const base = packages["@hobo/patterns"].path;
			for (const folder of ["patterns", "atoms", "vocabulary"]) {
				for (const file of readdirSync(join(root, base, folder), {
					recursive: true,
					withFileTypes: true,
				})) {
					if (!file.isFile()) continue;
					const src = join(file.parentPath, file.name);
					const data = readFileSync(src);
					assets[relative(join(root, base), src)] = hash(data);
					emit("dist/" + relative(root, src), data);
				}
			}
		}
		for (const [sub, spec] of Object.entries(distribution.entries))
			if (!prior.has(spec)) prior.set(spec, name + sub.slice(1));
		for (const sub of Object.keys(exports)) {
			const spec = name + sub.slice(1);
			prior.set(spec, spec);
		}
		if (facade)
			emit(
				"README.md",
				readFileSync(join(root, workspace(name).dir, "README.md")),
			);
		exports["./package.json"] = "./package.json";
		const staged = {
			name,
			version,
			type: "module",
			license: "MIT",
			repository: { type: "git", url: "git+" + scope.repository + ".git" },
			publishConfig: { access: "public" },
			engines: { node: ">=24" },
			exports,
			bin,
			dependencies,
			peerDependencies,
			peerDependenciesMeta: Object.fromEntries(
				Object.keys(peerDependencies).map((dep) => [dep, { optional: true }]),
			),
		};
		emit("package.json", JSON.stringify(staged, null, 2) + "\n");
		emit("LICENSE", readFileSync(join(root, "LICENSE")));
		emit(
			"BUNDLE-PROVENANCE.json",
			JSON.stringify({
				revisions,
				packages,
				sourceHashes,
				outputs,
				assets,
				declarationPackages,
				declarationSources,
			}) + "\n",
		);
		return { workspaceName, pkgDir, staged };
	}
	return distributions.map(assemble);
}
