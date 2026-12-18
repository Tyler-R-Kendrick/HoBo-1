import { existsSync, realpathSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { GENERATED_APP_MANIFEST } from "@hobo/codegen";
import { isJsonObject, isJsonString, parseJsonValue } from "@hobo/core/json";
import { textDigest } from "ts-autocode-grounding";
import { sha256Bytes } from "./events.js";

function contained(root: string, file: string): boolean {
	const path = relative(root, file);
	return !isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`);
}

export function projectFile(project: string, path: string): string {
	const file = resolve(project, path);
	if (isAbsolute(path) || !contained(resolve(project), file))
		throw new Error(`Application path must be project-relative: ${path}`);
	if (existsSync(file) && !contained(realpathSync(project), realpathSync(file)))
		throw new Error(`Application path escapes the project: ${path}`);
	return file;
}

async function workspaceRoot(project: string): Promise<string> {
	for (
		let directory = realpathSync(project);
		;
		directory = dirname(directory)
	) {
		const marker = join(directory, "pnpm-workspace.yaml");
		if (existsSync(marker) && contained(directory, realpathSync(marker)))
			return directory;
		const metadata = join(directory, "package.json");
		if (existsSync(metadata)) {
			const value = parseJsonValue(await readFile(metadata, "utf8"));
			if (
				isJsonObject(value) &&
				(Array.isArray(value.workspaces) ||
					(isJsonObject(value.workspaces) &&
						Array.isArray(value.workspaces.packages)))
			)
				return directory;
		}
		if (dirname(directory) === directory) return realpathSync(project);
	}
}

export async function sourceSnapshot(project: string): Promise<{
	readonly files: readonly {
		readonly path: string;
		readonly file: string;
		readonly expected: string;
	}[];
	readonly rawBytes: boolean;
}> {
	const file = join(project, GENERATED_APP_MANIFEST);
	if (!existsSync(file)) return { files: [], rawBytes: false };
	const manifest = parseJsonValue(await readFile(file, "utf8"));
	if (!isJsonObject(manifest)) return { files: [], rawBytes: false };
	const authority = await workspaceRoot(project);
	const files: { path: string; file: string; expected: string }[] = [];
	for (const [external, digests] of [
		[false, manifest.sourceDigests],
		[true, manifest.externalSourceDigests],
	] as const) {
		if (!isJsonObject(digests)) continue;
		for (const [path, expected] of Object.entries(digests)) {
			if (!isJsonString(expected) || !/^sha256:[a-f0-9]{64}$/u.test(expected))
				throw new Error(`Invalid application input digest: ${path}`);
			if (
				external &&
				(isAbsolute(path) || !path.startsWith("../") || path.includes("\0"))
			)
				throw new Error(
					`External application input must be workspace-relative: ${path}`,
				);
			const externalFile = external ? resolve(project, path) : undefined;
			if (
				externalFile &&
				existsSync(externalFile) &&
				!contained(authority, realpathSync(externalFile))
			)
				throw new Error(
					`External application input escapes the configured workspace: ${path}`,
				);
			files.push({
				path,
				file: externalFile ?? projectFile(project, path),
				expected,
			});
		}
	}
	return { files, rawBytes: manifest.sourceDigestEncoding === "raw" };
}

export async function recordedAppInputsMatch(
	project: string,
): Promise<boolean> {
	let snapshot: Awaited<ReturnType<typeof sourceSnapshot>>;
	try {
		snapshot = await sourceSnapshot(project);
	} catch {
		return false;
	}
	if (snapshot.files.length === 0) return false;
	for (const { file, expected } of snapshot.files) {
		let bytes: Buffer;
		try {
			if (!(await stat(file)).isFile()) return false;
			bytes = await readFile(file);
		} catch {
			return false;
		}
		const actual = snapshot.rawBytes
			? sha256Bytes(bytes)
			: textDigest(bytes.toString("utf8"));
		if (actual !== expected) return false;
	}
	return true;
}
