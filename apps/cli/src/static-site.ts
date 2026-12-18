import { constants, existsSync } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { basename, extname, join, resolve } from "node:path";

const types = new Map([
	[".html", "text/html; charset=utf-8"],
	[".css", "text/css; charset=utf-8"],
	[".js", "text/javascript; charset=utf-8"],
	[".mjs", "text/javascript; charset=utf-8"],
	[".wasm", "application/wasm"],
	[".webmanifest", "application/manifest+json"],
	[".svg", "image/svg+xml"],
	[".ico", "image/x-icon"],
	[".png", "image/png"],
	[".jpg", "image/jpeg"],
	[".jpeg", "image/jpeg"],
	[".webp", "image/webp"],
	[".avif", "image/avif"],
	[".gif", "image/gif"],
	[".woff", "font/woff"],
	[".woff2", "font/woff2"],
	[".ttf", "font/ttf"],
	[".otf", "font/otf"],
]);

export function assetType(path: string) {
	return path === "robots.txt"
		? "text/plain; charset=utf-8"
		: types.get(extname(path).toLowerCase());
}

export class UnsafeStaticSite extends Error {
	refusal() {
		return {
			ok: false,
			status: "refused",
			code: "HOBO_STATIC_SITE_UNSAFE",
			message: this.message,
			remediation: [
				"Select a dedicated folder of public assets with a nonempty index.html. Keep source, secrets, maps and links outside it.",
				"Check the folder with `hobo inspect source --cwd ./dist` before running `hobo up --cwd ./dist`.",
			],
		};
	}
}

async function inspectPath(path: string) {
	return lstat(path).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return undefined;
		throw error;
	});
}

async function checkState(path: string) {
	for await (const item of await opendir(path)) {
		if (item.isSymbolicLink() || ["build", "generated"].includes(item.name))
			throw new UnsafeStaticSite(
				"HoBo state must be private to the output folder and free of links and build output.",
			);
	}
}

export function outputSelectionRefusal(cwd: string, projectDir: string) {
	if (resolve(cwd) === resolve(projectDir)) return;
	if (
		basename(cwd) !== "dist" &&
		existsSync(cwd) &&
		!existsSync(join(cwd, "index.html"))
	)
		return;
	return new UnsafeStaticSite(
		"The selected output folder has no matching deployment or entry point. HoBo will not change its parent project.",
	).refusal();
}

export async function inspectStaticSite(directory: string) {
	const root = resolve(directory);
	const entry = await inspectPath(join(root, "index.html"));
	if (!entry) return undefined;
	if (!entry.isFile() || entry.nlink !== 1 || (await realpath(root)) !== root)
		throw new UnsafeStaticSite(
			"Select a real output folder without symbolic links.",
		);
	const present = (name: string) => existsSync(join(root, name));
	if (["src", "dist", "hobo.bindle.json"].some(present)) {
		const { BINDLE_SOURCE_CANDIDATES } = await import("@hobo/commands");
		const binder = [
			"hobo.bindle.json",
			...BINDLE_SOURCE_CANDIDATES.filter((name) => name.includes("/bindle.")),
		].find(present);
		if (binder) {
			const file = join(root, binder);
			if (
				(await realpath(file)) !== file ||
				BINDLE_SOURCE_CANDIDATES.some(
					(name) => name.includes("app.") && present(name),
				)
			)
				throw new UnsafeStaticSite(
					"Keep browser app scripts and links separate from executable Bindle entries.",
				);
			return undefined;
		}
	}
	let entries = 0;
	let bytes = 0;
	const assets = new Map<string, number>();
	async function walk(path: string, depth: number): Promise<void> {
		if (depth > 16)
			throw new UnsafeStaticSite("The site exceeds 16 levels of directories.");
		const dir = join(root, path);
		for await (const item of await opendir(dir)) {
			const name = item.name;
			const key = path ? `${path}/${name}` : name;
			const absolute = join(dir, name);
			const info = await lstat(absolute);
			if (!path && name === ".hobo" && info.isDirectory()) {
				await checkState(absolute);
				continue;
			}
			if (++entries > 4096)
				throw new UnsafeStaticSite(
					"The site exceeds 4096 files and directories.",
				);
			if (
				info.isSymbolicLink() ||
				(!info.isDirectory() && (!info.isFile() || info.nlink !== 1))
			)
				throw new UnsafeStaticSite(
					"The site contains a link or a special file.",
				);
			if (
				!/^[a-z0-9_@-][a-z0-9_.@ -]*$/iu.test(name) ||
				/^(?:src|dist|build|node_modules|vendor|coverage|test|tests|env|secrets?|credentials?|server|private|.*\.config)(?:\.|$)/iu.test(
					name,
				)
			)
				throw new UnsafeStaticSite(
					"The folder contains source, private or hidden files, or unsupported path characters.",
				);
			if (info.isDirectory()) {
				await walk(key, depth + 1);
				continue;
			}
			if (!assetType(key))
				throw new UnsafeStaticSite(
					"The site contains an unsupported file. Use HTML, CSS, JS, MJS, WASM, images, fonts, a webmanifest or robots.txt.",
				);
			bytes += info.size;
			if (info.size > 16 * 1024 * 1024 || bytes > 64 * 1024 * 1024)
				throw new UnsafeStaticSite(
					"The site exceeds 16 MiB per file or 64 MiB total.",
				);
			if (key === "index.html" && info.size === 0)
				throw new UnsafeStaticSite("The site has an empty index.html.");
			assets.set(key, info.size);
		}
	}
	try {
		await walk("", 0);
	} catch (error) {
		if (error instanceof UnsafeStaticSite) throw error;
		throw new UnsafeStaticSite("Some site files changed or could not be read.");
	}
	if (!assets.has("index.html"))
		throw new UnsafeStaticSite("Provide index.html as a regular file.");
	return {
		assets,
		summary: { entry: "index.html", files: assets.size, bytes },
	};
}

export type StaticSite = NonNullable<
	Awaited<ReturnType<typeof inspectStaticSite>>
>;

export async function readStaticAsset(file: string, size: number | undefined) {
	if (size === undefined || (await realpath(file)) !== file)
		throw new UnsafeStaticSite("The asset path changed after inspection.");
	const handle = await open(
		file,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	);
	try {
		const stat = await handle.stat();
		if (!stat.isFile() || stat.size !== size || stat.nlink !== 1)
			throw new UnsafeStaticSite("An asset changed after inspection.");
		const body = Buffer.alloc(size);
		let offset = 0;
		while (offset < size) {
			const { bytesRead } = await handle.read(
				body,
				offset,
				size - offset,
				offset,
			);
			if (!bytesRead)
				throw new UnsafeStaticSite("An asset changed during capture.");
			offset += bytesRead;
		}
		return body;
	} finally {
		await handle.close();
	}
}
