import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import {
	GENERATED_APP_MANIFEST,
	GENERATED_APP_ROOT,
	packageDeclaration,
} from "@hobo/codegen";
import { isJsonObject } from "@hobo/core/json";
import { BuildError } from "./errors.js";
import { sha256Bytes } from "./events.js";
import type { BuildArtifact } from "./parse.js";

const NODE_APP_ROOT = ".hobo/build/node-app";

export interface NodeAppBuiltArtifact {
	readonly artifact: BuildArtifact;
	readonly bytes: Buffer;
}

export async function hasGeneratedTypeScriptApp(
	projectRoot: string,
): Promise<boolean> {
	const metadataPath = join(projectRoot, "hobo.bindle.json");
	if (existsSync(metadataPath)) {
		let metadata: unknown;
		try {
			metadata = JSON.parse(await readFile(metadataPath, "utf8"));
		} catch (error) {
			throw new BuildError(
				"HOBO_BUILD_SOURCE_PARSE",
				`Cannot parse hobo.bindle.json: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		if (isJsonObject(metadata) && Object.hasOwn(metadata, "services"))
			return false;
	}
	if (!existsSync(join(projectRoot, GENERATED_APP_ROOT, "app.ts")))
		return false;
	let manifest: unknown;
	try {
		manifest = JSON.parse(
			await readFile(join(projectRoot, GENERATED_APP_MANIFEST), "utf8"),
		);
	} catch {
		return false;
	}
	return (
		isJsonObject(manifest) &&
		manifest.schema === "hobo.codegen-manifest/v1" &&
		manifest.generatedBy === "hobo codegen" &&
		manifest.guestLanguage === "ts" &&
		Array.isArray(manifest.layout) &&
		manifest.layout.includes(GENERATED_APP_ROOT)
	);
}

export async function buildTypeScriptApp(
	projectRoot: string,
): Promise<readonly NodeAppBuiltArtifact[]> {
	const root = resolve(projectRoot);
	const generatedRoot = join(root, GENERATED_APP_ROOT);
	const outputRoot = join(root, NODE_APP_ROOT);
	const artifacts = new Map<string, Buffer>();
	const entryNames = ["app", "bindings", "trainables"].filter((name) =>
		existsSync(join(generatedRoot, `${name}.ts`)),
	);
	try {
		const { build } = await import("esbuild");
		const result = await build({
			absWorkingDir: root,
			entryPoints: Object.fromEntries(
				entryNames.map((name) => [name, join(generatedRoot, `${name}.ts`)]),
			),
			outdir: outputRoot,
			outExtension: { ".js": ".mjs" },
			bundle: true,
			splitting: true,
			packages: "external",
			external: ["./runtime/*"],
			format: "esm",
			platform: "node",
			target: "node20",
			write: false,
			logLevel: "silent",
		});
		for (const file of result.outputFiles) {
			const path = relative(root, file.path).split(sep).join("/");
			artifacts.set(path, Buffer.from(file.contents));
		}
		async function copyGenerated(
			directory: string,
			runtime = false,
		): Promise<void> {
			for (const entry of (
				await readdir(directory, { withFileTypes: true })
			).sort((left, right) => left.name.localeCompare(right.name))) {
				const source = join(directory, entry.name);
				if (entry.isSymbolicLink())
					throw new BuildError(
						"HOBO_BUILD_PATH_INVALID",
						"Generated runtime packaging refuses symbolic links",
					);
				if (entry.isDirectory()) {
					await copyGenerated(
						source,
						runtime || source === join(generatedRoot, "runtime"),
					);
					continue;
				}
				if (!entry.isFile())
					throw new BuildError(
						"HOBO_BUILD_PATH_INVALID",
						"Generated runtime packaging requires ordinary files",
					);
				if (!runtime && !/\.d\.[cm]?ts$/u.test(entry.name)) continue;
				let target = relative(generatedRoot, source);
				const publicEntry = entryNames.find(
					(name) => target === `${name}.d.ts`,
				);
				if (publicEntry) {
					if (existsSync(join(generatedRoot, `${publicEntry}.d.mts`))) continue;
					target = `${publicEntry}.d.mts`;
				}
				const path = join(NODE_APP_ROOT, target).split(sep).join("/");
				if (artifacts.has(path))
					throw new BuildError(
						"HOBO_BUILD_PATH_INVALID",
						`Node app artifact paths collide: ${path}`,
					);
				const bytes = await readFile(source);
				artifacts.set(
					path,
					/\.d\.[cm]?ts$/u.test(source)
						? Buffer.from(
								packageDeclaration(
									bytes.toString("utf8"),
									source,
									generatedRoot,
									entryNames,
								),
							)
						: bytes,
				);
			}
		}
		await copyGenerated(generatedRoot);
	} catch (error) {
		if (error instanceof BuildError) throw error;
		throw new BuildError(
			"HOBO_BUILD_SOURCE_PARSE",
			`Cannot package TypeScript application: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	if (!artifacts.has(`${NODE_APP_ROOT}/app.mjs`))
		throw new BuildError(
			"HOBO_BUILD_SOURCE_MISSING",
			"TypeScript app bundler emitted no app.mjs entrypoint",
		);
	for (const entry of entryNames)
		if (!artifacts.has(`${NODE_APP_ROOT}/${entry}.d.mts`))
			throw new BuildError(
				"HOBO_BUILD_SOURCE_MISSING",
				`TypeScript app codegen emitted no ${entry}.d.mts declaration entrypoint`,
			);
	return [...artifacts]
		.sort(([left], [right]) => left.localeCompare(right))
		.map(([path, bytes]) => ({
			artifact: {
				service: "app",
				kind: "node-app",
				runtime: "node",
				path,
				mediaType: /\.[cm]?js$/u.test(path)
					? "application/javascript"
					: path.endsWith(".css")
						? "text/css"
						: "application/octet-stream",
				digest: sha256Bytes(bytes),
				source: `${GENERATED_APP_ROOT}/app.ts`,
			},
			bytes,
		}));
}
