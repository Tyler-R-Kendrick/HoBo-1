import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
	lstat,
	mkdir,
	mkdtemp,
	open,
	readdir,
	realpath,
	rename,
	rm,
	statfs,
	writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import { z } from "zod";
import {
	type ApplicationBundle,
	applicationFileName,
	validateApplication,
} from "./cd-application.js";
import { parseJsonValue } from "./json.js";

export const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/u);
const file = z.strictObject({
	path: applicationFileName,
	digest,
	size: z
		.number()
		.int()
		.min(0)
		.max(256 * 1024 * 1024),
	executable: z.boolean(),
});
const pointer = z.strictObject({
	freight: digest,
	entry: z.string().min(1),
	files: z.array(file).min(1).max(254).optional(),
});
const state = z.strictObject({
	owner: z.string().min(1),
	fence: z.string().regex(/^\d+$/u),
	active: pointer.optional(),
	predecessor: pointer.optional(),
	recovery: pointer.nullable().optional(),
	installed: z.array(digest).max(1024).optional(),
});
export type Pointer = z.infer<typeof pointer>;
export type State = z.infer<typeof state>;

export function machinePointer(
	root: string,
	freight: string,
	app: ApplicationBundle,
): Pointer {
	const spec = validateApplication(app.spec);
	const entries = spec.files.map((path) => {
		const bytes = app.files.get(path);
		if (!bytes) throw new Error("Missing installation member.");
		return {
			path,
			size: bytes.byteLength,
			digest: sha256Digest(bytes),
			executable: spec.kind === "native" && path === spec.entry,
		};
	});
	if (
		app.files.size !== entries.length ||
		!app.entry.length ||
		sha256Digest(app.entry) !==
			entries.find((e) => e.path === spec.entry)?.digest ||
		entries.reduce((n, f) => n + f.size, 0) > 256 * 1024 * 1024
	)
		throw new Error("Invalid machine package.");
	return pointer.parse({
		freight,
		entry: join(root, freight.slice(7), spec.entry),
		files: entries,
	});
}

async function exists(path: string) {
	try {
		return await lstat(path);
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT")
			return;
		throw error;
	}
}

export async function checkMachineRoot(root: string) {
	const stat = await lstat(root);
	if (
		(await realpath(root)) !== root ||
		!stat.isDirectory() ||
		dirname(root) === root ||
		(process.platform !== "win32" &&
			((stat.mode & 0o022) !== 0 || stat.uid !== process.getuid?.()))
	)
		throw new Error("Use a private existing machine directory.");
	for (const name of [
		"lease.sqlite",
		"lease.sqlite-wal",
		"lease.sqlite-shm",
		"lease.sqlite-journal",
		"active.json",
	]) {
		const info = await exists(join(root, name));
		if (info && (!info.isFile() || info.nlink !== 1))
			throw new Error("Unsafe machine control file.");
	}
}

async function read(path: string, limit: number, mode?: number) {
	const stat = await lstat(path);
	if (
		!stat.isFile() ||
		stat.nlink !== 1 ||
		stat.size > limit ||
		(await realpath(path)) !== path ||
		(mode !== undefined &&
			process.platform !== "win32" &&
			(stat.mode & 0o777) !== mode)
	)
		throw new Error("Unsafe installation file.");
	const handle = await open(
		path,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	);
	try {
		const current = await handle.stat();
		if (
			!current.isFile() ||
			current.ino !== stat.ino ||
			current.dev !== stat.dev
		)
			throw new Error("Installation file changed.");
		const bytes = Buffer.alloc(stat.size + 1);
		let offset = 0;
		while (offset < bytes.length) {
			const part = await handle.read(
				bytes,
				offset,
				bytes.length - offset,
				offset,
			);
			if (!part.bytesRead) break;
			offset += part.bytesRead;
		}
		if (offset !== stat.size) throw new Error("Installation file changed.");
		return bytes.subarray(0, offset);
	} finally {
		await handle.close();
	}
}

export async function readState(path: string, owner: string): Promise<State> {
	if (!(await exists(path))) return { owner, fence: "0" };
	const saved = state.parse(
		parseJsonValue((await read(path, 1024 * 1024)).toString("utf8")),
	);
	if (saved.owner !== owner)
		throw new Error("The installation is owned by another Camp.");
	return saved;
}
async function sync(path: string) {
	if (process.platform === "win32") return;
	const directory = await open(path, "r");
	try {
		await directory.sync();
	} finally {
		await directory.close();
	}
}
export async function update(path: string, value: State) {
	const temp = `${path}.${randomUUID()}`;
	try {
		await writeFile(temp, JSON.stringify(state.parse(value)), {
			flag: "wx",
			mode: 0o600,
			flush: true,
		});
		await rename(temp, path);
		await sync(dirname(path));
	} finally {
		await rm(temp, { force: true });
	}
}

async function verify(directory: string, files: NonNullable<Pointer["files"]>) {
	if (
		(await realpath(directory)) !== directory ||
		!(await lstat(directory)).isDirectory()
	)
		throw new Error("Unsafe machine directory.");
	const entries = await readdir(directory, {
		recursive: true,
		withFileTypes: true,
	});
	if (
		entries.some((e) => !e.isDirectory() && !e.isFile()) ||
		entries.filter((e) => e.isFile()).length !== files.length
	)
		throw new Error("Machine package membership changed.");
	let remaining = 256 * 1024 * 1024;
	for (const f of files) {
		const bytes = await read(
			join(directory, f.path),
			Math.min(f.size, remaining),
			f.executable ? 0o500 : 0o400,
		);
		if (bytes.length !== f.size || sha256Digest(bytes) !== f.digest)
			throw new Error("Installed application verification failed.");
		remaining -= bytes.length;
	}
}
export async function intact(root: string, item: Pointer) {
	const directory = join(root, item.freight.slice(7));
	if (!item.files?.some((f) => join(directory, f.path) === item.entry))
		throw new Error("Missing verified predecessor index.");
	await verify(directory, item.files);
}

export async function checkMachineCapacity(
	root: string,
	files: readonly Readonly<{ size: number }>[],
	budget: number | undefined,
) {
	const fs = await statfs(root, { bigint: true });
	const bytes = files.reduce((n, f) => n + f.size, 0);
	const required = BigInt(bytes) + BigInt(1024 * 1024 + files.length * 8192);
	if (
		(budget !== undefined && budget < bytes) ||
		fs.bavail * fs.bsize < required ||
		(fs.files > 0n && fs.ffree < BigInt(2 * files.length + 8))
	)
		throw new Error("Insufficient release disk budget.");
}

export async function stage(
	root: string,
	item: Pointer,
	app: ApplicationBundle,
	budget: number | undefined,
) {
	const directory = join(root, item.freight.slice(7));
	if (await exists(directory)) return intact(root, item);
	if (!item.files) throw new Error("Missing machine index.");
	await checkMachineCapacity(root, item.files, budget);
	const temp = await mkdtemp(join(root, ".install-"));
	try {
		for (const f of item.files) {
			const path = join(temp, f.path);
			const bytes = app.files.get(f.path);
			if (!bytes) throw new Error("Missing installation member.");
			await mkdir(dirname(path), { recursive: true, mode: 0o700 });
			await writeFile(path, bytes, {
				flag: "wx",
				mode: f.executable ? 0o500 : 0o400,
				flush: true,
			});
			await sync(dirname(path));
		}
		await verify(temp, item.files);
		await sync(temp);
		await rename(temp, directory);
		await sync(root);
	} finally {
		await rm(temp, { force: true, recursive: true });
	}
}

export async function collect(
	root: string,
	saved: State,
	holds: readonly string[],
	guard: () => Promise<void>,
) {
	const live = new Set([
		...holds,
		saved.active?.freight,
		saved.predecessor?.freight,
		saved.recovery?.freight,
	]);
	const installed = [];
	for (const id of saved.installed ?? []) {
		if (live.has(id)) {
			installed.push(id);
			continue;
		}
		const dir = join(root, id.slice(7));
		const stat = await exists(dir);
		if (!stat) continue;
		if (!stat.isDirectory() || (await realpath(dir)) !== dir)
			throw new Error("Unsafe retired release directory.");
		await guard();
		await rm(dir, { recursive: true });
	}
	return installed;
}
