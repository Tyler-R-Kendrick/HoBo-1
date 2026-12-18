import {
	createCipheriv,
	createDecipheriv,
	type KeyObject,
	randomBytes,
} from "node:crypto";
import {
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import {
	directory,
	fingerprint,
	flushDirectory,
	type RecoveryLease,
} from "./files.js";

export interface SnapshotObject {
	readonly path: string;
	readonly bytes: Uint8Array;
}
export interface BackupSchedule {
	readonly app: string;
	readonly keyRef: string;
	readonly vault: string;
	readonly scratch: string;
	readonly intervalMs: number;
	readonly startsAt: number;
	readonly retain: number;
	readonly rpoMs: number;
	readonly rtoMs: number;
}

export interface SnapshotAccess {
	resolve: (reference: string) => Promise<KeyObject | undefined>;
	verify: (freshTarget: string) => Promise<boolean>;
	now: () => number;
}

const limit = 64 * 1024 * 1024;
const maxEntries = 4096;
const snapshotMagic = Buffer.from("hobo-backup-v1\0");
const locator = /^owner:\/\/[A-Za-z0-9_.-]{1,180}$/;
const identifier = /^[a-zA-Z0-9_-]{1,100}$/;

function time(value: number) {
	if (!Number.isSafeInteger(value) || value < 0)
		throw new Error("Invalid recovery clock or limit");
	return value;
}

function frame(path: string, bytes: Uint8Array, seen: Set<string>) {
	if (
		!path ||
		path.length > 240 ||
		path.split("/").some((segment) => !/^[\w-][\w.-]{0,99}$/.test(segment)) ||
		seen.has(path.toLowerCase())
	)
		throw new Error("Invalid or duplicate recovery path");
	seen.add(path.toLowerCase());
	if (
		!(bytes instanceof Uint8Array) ||
		bytes.length > limit ||
		seen.size > maxEntries
	)
		throw new Error("Invalid snapshot object or size");
	return { path, bytes };
}

export function encodeSnapshot(objects: readonly SnapshotObject[]) {
	if (!objects.length) throw new Error("Empty snapshot");
	const entries: Buffer[] = [snapshotMagic];
	const seen = new Set<string>();
	let total = snapshotMagic.length;
	for (const object of objects) {
		const { path, bytes } = frame(object.path, object.bytes, seen);
		const name = Buffer.from(path);
		const header = Buffer.alloc(6);
		header.writeUInt16BE(name.length);
		header.writeUInt32BE(bytes.length, 2);
		total += 6 + name.length + bytes.length;
		if (total > limit) throw new Error("Snapshot exceeds 64 MiB");
		entries.push(header, name, Buffer.from(bytes));
	}
	return Buffer.concat(entries);
}

export function decodeSnapshot(data: Buffer) {
	if (
		!data.subarray(0, snapshotMagic.length).equals(snapshotMagic) ||
		data.length > limit
	)
		throw new Error("Unsupported backup format");
	const seen = new Set<string>();
	const result: SnapshotObject[] = [];
	let at = snapshotMagic.length;
	while (at < data.length) {
		if (at + 6 > data.length) throw new Error("Truncated snapshot entry");
		const n = data.readUInt16BE(at),
			size = data.readUInt32BE(at + 2);
		at += 6;
		if (at + n + size > data.length) throw new Error("Truncated snapshot data");
		const path = data.toString("utf8", at, at + n);
		at += n;
		result.push(frame(path, data.subarray(at, at + size), seen));
		at += size;
	}
	if (!result.length) throw new Error("Empty snapshot");
	return result;
}

export async function recoverFiles(
	parent: string,
	objects: readonly SnapshotObject[],
	verify: SnapshotAccess["verify"],
) {
	const target = mkdtempSync(join(directory(parent), "restore-"));
	try {
		const seen = new Set<string>();
		for (const object of objects) {
			const { path, bytes } = frame(object.path, object.bytes, seen);
			const file = join(target, path);
			mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
			writeFileSync(file, bytes, { flag: "wx", mode: 0o600, flush: true });
			if (fingerprint(bytes) !== fingerprint(readFileSync(file)))
				throw new Error("Restored checksums differ");
		}
		if (!objects.length || (await verify(target)) !== true)
			throw new Error("Application read failed in isolated target");
		return target;
	} catch (error) {
		rmSync(target, { recursive: true, force: true });
		throw error;
	}
}

export function scheduledBackups(
	input: BackupSchedule,
	access: SnapshotAccess & { readonly lease: RecoveryLease },
) {
	const spec = Object.freeze({ ...input });
	const { app, keyRef, intervalMs, startsAt, retain, rpoMs, rtoMs } = spec;
	if (
		!identifier.test(app) ||
		!locator.test(keyRef) ||
		!time(intervalMs) ||
		!time(retain)
	)
		throw new Error(
			"Check application ID, owner key reference, schedule and retention",
		);
	time(startsAt);
	time(rpoMs);
	time(rtoMs);
	const vault = directory(spec.vault);
	const scratch = directory(spec.scratch);
	if (
		vault === scratch ||
		scratch.startsWith(`${vault}${sep}`) ||
		vault.startsWith(`${scratch}${sep}`)
	)
		throw new Error("Select an isolated restore location");
	const prefix = fingerprint(JSON.stringify([app, keyRef]));
	const filename = (point: number) =>
		join(vault, `${prefix}-${time(point)}.hbk`);
	const now = () => time(access.now());
	function inventory() {
		return readdirSync(vault)
			.filter((name) => name.startsWith(`${prefix}-`) && name.endsWith(".hbk"))
			.map((name) => {
				const point = Number(name.slice(prefix.length + 1, -4));
				if (basename(filename(point)) !== name)
					throw new Error("Inspect unexpected backup filenames");
				const stats = lstatSync(filename(point));
				if (!stats.isFile() || stats.nlink !== 1 || stats.size > limit + 28)
					throw new Error("Inspect non-file or oversize backup");
				return { point, bytes: stats.size };
			})
			.sort((a, b) => b.point - a.point);
	}
	async function key() {
		const material = await access.resolve(keyRef);
		if (material?.type !== "secret" || material.symmetricKeySize !== 32)
			throw new Error("Reauthorize the backup key reference");
		return material;
	}
	const leasePath = join(vault, `${fingerprint(app)}.lease.sqlite`);
	function open(point: number) {
		return access.lease(leasePath, async () => {
			if (!inventory().some((row) => row.point === point))
				throw new Error("Snapshot is missing");
			return readSealed(point, filename(point));
		});
	}
	async function readSealed(point: number, file: string) {
		const material = await key();
		const payload = readFileSync(file);
		if (payload.length < 29) throw new Error("Snapshot integrity failed");
		const decipher = createDecipheriv(
			"aes-256-gcm",
			material,
			payload.subarray(0, 12),
		);
		decipher.setAAD(Buffer.from(basename(filename(point))));
		decipher.setAuthTag(payload.subarray(12, 28));
		try {
			return decodeSnapshot(
				Buffer.concat([
					decipher.update(payload.subarray(28)),
					decipher.final(),
				]),
			);
		} catch {
			throw new Error(
				"Snapshot integrity failed. Check the object and key version.",
			);
		}
	}
	function restore(point: number) {
		return restoreFrom(point, scratch, () => open(point));
	}
	async function restoreFrom(
		point: number,
		location: string,
		read: () => Promise<readonly SnapshotObject[]>,
	) {
		const start = now();
		if (start < point) throw new Error("Snapshot clock is in the future");
		const target = await recoverFiles(location, await read(), access.verify);
		try {
			const elapsedMs = time(now() - start),
				ageMs = start - point;
			return {
				target,
				point,
				elapsedMs,
				ageMs,
				rpoMet: ageMs <= rpoMs,
				rtoMet: elapsedMs <= rtoMs,
			};
		} catch (error) {
			rmSync(target, { recursive: true, force: true });
			throw error;
		}
	}
	async function drill(point: number) {
		const { target, ...proof } = await restore(point);
		rmSync(target, { recursive: true, force: true });
		return proof;
	}
	const pending = join(vault, `${prefix}.pending`);
	const staging = join(
		scratch,
		`.scheduled-${fingerprint(JSON.stringify([vault, prefix]))}`,
	);
	function clearStage() {
		rmSync(pending, { force: true });
		if (!lstatSync(staging, { throwIfNoEntry: false })) return;
		const folder = directory(staging);
		for (const entry of readdirSync(folder)) {
			if (!/^restore-[a-zA-Z0-9]{6}$/.test(entry))
				throw new Error(
					"Inspect unexpected files in the backup verification directory",
				);
			rmSync(join(folder, entry), { recursive: true, force: true });
		}
		rmdirSync(folder);
	}
	async function tick(capture: () => Promise<readonly SnapshotObject[]>) {
		return access.lease(leasePath, () => runDue(capture));
	}
	async function runDue(capture: () => Promise<readonly SnapshotObject[]>) {
		clearStage();
		const point = now();
		const previous = inventory()[0]?.point;
		if (previous !== undefined && point < previous)
			throw new Error("Backup clock regressed");
		const due = previous === undefined ? startsAt : time(previous + intervalMs);
		if (point < due) return { status: "waiting", due };
		const missed = point - due >= intervalMs;
		const warning = missed
			? "A backup interval was missed. Inspect scheduler availability."
			: null;
		const material = await key();
		const bytes = encodeSnapshot(await capture());
		const nonce = randomBytes(12);
		const cipher = createCipheriv("aes-256-gcm", material, nonce);
		cipher.setAAD(Buffer.from(basename(filename(point))));
		const encrypted = Buffer.concat([cipher.update(bytes), cipher.final()]);
		const file = filename(point);
		let proof: Awaited<ReturnType<typeof drill>>;
		try {
			writeFileSync(
				pending,
				Buffer.concat([nonce, cipher.getAuthTag(), encrypted]),
				{ flag: "wx", mode: 0o600, flush: true },
			);
			const { target, ...verified } = await restoreFrom(point, staging, () =>
				readSealed(point, pending),
			);
			rmSync(target, { recursive: true, force: true });
			proof = verified;
			if (lstatSync(file, { throwIfNoEntry: false }))
				throw new Error("Backup point already exists");
			renameSync(pending, file);
			flushDirectory(vault);
		} finally {
			clearStage();
		}
		const rows = inventory();
		for (const row of rows.slice(retain)) {
			if (row.point < point) rmSync(filename(row.point));
		}
		return { status: "verified", warning, proof, inventory: inventory() };
	}
	return { inventory, restore, drill, open, tick };
}
