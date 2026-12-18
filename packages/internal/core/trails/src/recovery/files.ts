import { createHash, randomUUID } from "node:crypto";
import {
	closeSync,
	existsSync,
	fsyncSync,
	linkSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

export type RecoveryLease = <T>(
	location: string,
	run: () => Promise<T>,
) => Promise<T>;

export function flushDirectory(folder: string) {
	const dir = openSync(folder, "r");
	try {
		fsyncSync(dir);
	} finally {
		closeSync(dir);
	}
}

export function fingerprint(data: string | Uint8Array) {
	return createHash("sha256").update(data).digest("hex");
}

export function directory(path: string) {
	const resolved = resolve(path);
	if (!isAbsolute(path) || dirname(resolved) === resolved || resolved !== path)
		throw new Error("Use an absolute, canonical, non-root recovery path");
	let ancestor = path;
	while (!lstatSync(ancestor, { throwIfNoEntry: false }))
		ancestor = dirname(ancestor);
	if (realpathSync(ancestor) !== ancestor)
		throw new Error("Use a canonical recovery path");
	mkdirSync(path, { recursive: true, mode: 0o700 });
	if (realpathSync(path) !== path)
		throw new Error("Use a canonical recovery path");
	return path;
}

export function publishOnce(path: string, data: string | Uint8Array) {
	const stage = join(dirname(path), `.stage-${randomUUID()}`);
	const fd = openSync(stage, "wx", 0o600);
	try {
		writeFileSync(fd, data);
		fsyncSync(fd);
		try {
			linkSync(stage, path);
		} catch (error) {
			if (!existsSync(path)) throw error;
			if (fingerprint(data) !== fingerprint(readFileSync(path)))
				throw new Error("Conflicting recovery record");
			return false;
		}
		flushDirectory(dirname(path));
		return true;
	} finally {
		closeSync(fd);
		rmSync(stage, { force: true });
	}
}
