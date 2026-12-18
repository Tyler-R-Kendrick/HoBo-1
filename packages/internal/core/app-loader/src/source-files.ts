import { constants } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { projectFile, sha256Bytes } from "@hobo/app-build";
import { checkProjectRoot } from "./_generated/cue/apploader/parse.js";

const managers = new Map([
	["package-lock.json", "npm"],
	["pnpm-lock.yaml", "pnpm"],
	["yarn.lock", "yarn"],
	["bun.lock", "bun"],
] as const);
const markers = [
	"hobo.bindle.json",
	"package.json",
	"index.html",
	"go.mod",
	"pyproject.toml",
	"requirements.txt",
	"Dockerfile",
] as const;
const candidates = [
	...markers,
	...managers.keys(),
	"main.go",
	"main.py",
	"app.py",
	"index.js",
	"server.js",
	"go.sum",
	"uv.lock",
	"poetry.lock",
	"pnpm-workspace.yaml",
];
const ignored = new Set([
	"node_modules",
	"dist",
	"build",
	"target",
	"vendor",
	"coverage",
	"venv",
	"__pycache__",
]);
export class SourceRefusal extends Error {}

export async function checkedDirectory(directory: string, root: string) {
	const base = await realpath(directory);
	const selected = projectFile(base, root);
	if (
		(await realpath(selected)) !== selected ||
		!(await lstat(selected)).isDirectory()
	)
		throw new SourceRefusal("Select a real directory inside the checkout.");
	return selected;
}

export async function chooseRoot(directory: string) {
	const found: string[] = [];
	const pending = ["."];
	let entries = 0;
	while (pending.length) {
		const root = pending.shift();
		if (!root) break;
		const dir = await opendir(await checkedDirectory(directory, root));
		let project = false;
		for await (const entry of dir) {
			if (++entries > 10000)
				throw new SourceRefusal("Too many entries. Set root explicitly.");
			if (entry.isFile() && markers.some((name) => entry.name === name))
				project = true;
			if (
				!entry.isDirectory() ||
				ignored.has(entry.name) ||
				entry.name.startsWith(".")
			)
				continue;
			const relative = root === "." ? entry.name : `${root}/${entry.name}`;
			if (checkProjectRoot(relative).ok && relative.split("/").length <= 4)
				pending.push(relative);
		}
		if (project) found.push(root);
	}
	if (found.length !== 1)
		throw new SourceRefusal(
			found.length
				? "Multiple build roots. Set root to one of " +
						found.sort().slice(0, 12).join(", ") +
						"."
				: "No supported metadata found. Set root to the project folder.",
		);
	return found[0] ?? ".";
}

export async function metadata(directory: string, name: string) {
	const file = resolve(directory, name);
	const stat = await lstat(file).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return undefined;
		throw error;
	});
	if (!stat) return undefined;
	const limit =
		name === "package.json" || name.startsWith("hobo.")
			? 1024 * 1024
			: 16 * 1024 * 1024;
	if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit)
		throw new SourceRefusal(`Use bounded regular files for ${name}.`);
	const handle = await open(
		file,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	);
	try {
		const now = await handle.stat();
		if (
			now.dev !== stat.dev ||
			now.ino !== stat.ino ||
			now.size !== stat.size ||
			now.ctimeMs !== stat.ctimeMs
		)
			throw new SourceRefusal(
				"Metadata changed during inspection. Retry on a fixed revision.",
			);
		const bytes = Buffer.alloc(stat.size);
		let offset = 0;
		while (offset < bytes.length) {
			const { bytesRead } = await handle.read(
				bytes,
				offset,
				bytes.length - offset,
				offset,
			);
			if (bytesRead === 0)
				throw new SourceRefusal(
					"Metadata changed during inspection. Retry on a fixed revision.",
				);
			offset += bytesRead;
		}
		if ((await handle.stat()).ctimeMs !== stat.ctimeMs)
			throw new SourceRefusal(
				"Metadata changed during inspection. Retry on a fixed revision.",
			);
		return bytes;
	} finally {
		await handle.close();
	}
}

export async function sourceFiles(directory: string, root: string) {
	const project = await checkedDirectory(directory, root);
	const digests = new Map<string, string>();
	const bodies = new Map<string, string>();
	const lockfiles = new Map<string, string>();
	for (const file of candidates) {
		const bytes = await metadata(project, file);
		if (!bytes) continue;
		digests.set(file, sha256Bytes(bytes));
		if (
			file === "package.json" ||
			file === "hobo.bindle.json" ||
			file === "Dockerfile"
		)
			bodies.set(file, bytes.toString("utf8"));
	}
	for (const [file, manager] of managers) {
		if (digests.has(file)) lockfiles.set(manager, file);
		if (root !== "." && digests.has("package.json")) {
			const shared = await metadata(directory, file);
			if (shared) {
				digests.set(`workspace/${file}`, sha256Bytes(shared));
				if (!lockfiles.has(manager))
					lockfiles.set(manager, `workspace/${file}`);
			}
		}
	}
	return { digests, bodies, lockfiles };
}

export async function checkEntrypoint(
	directory: string,
	root: string,
	entry: string,
) {
	const project = await checkedDirectory(directory, root);
	const file = projectFile(project, entry);
	if ((await realpath(file)) !== file || !(await lstat(file)).isFile())
		throw new SourceRefusal("Select a regular entrypoint inside the project.");
}

export async function checkOutput(
	directory: string,
	root: string,
	output: string,
) {
	let current = await checkedDirectory(directory, root);
	if (output === ".") return;
	for (const segment of output.split("/")) {
		current = projectFile(current, segment);
		const stat = await lstat(current).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return undefined;
			throw error;
		});
		if (!stat) return;
		if (!stat.isDirectory() || stat.isSymbolicLink())
			throw new SourceRefusal(
				"Choose an output directory within the selected project without symbolic links.",
			);
	}
}
