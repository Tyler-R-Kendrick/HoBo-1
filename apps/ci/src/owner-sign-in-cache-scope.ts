import { createHash, hkdfSync, randomBytes } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	fsyncSync,
	linkSync,
	lstatSync,
	openSync,
	readSync,
	realpathSync,
} from "node:fs";
import path from "node:path";
import { toUSVString } from "node:util";
import type { TrustedVault } from "@hobo-labs/core";
import { openSqlite, type SqliteConnection } from "@hobo-labs/core/sqlite";
import { z } from "zod";
import { KEPT_STORE_SIGN_INS } from "./owner-channel.js";
import {
	noFollow,
	OwnerSignInCacheUnavailableError,
	type OwnerSignInEntries,
	ownerSignInCache,
	ownerSignInCacheDirectory,
	removeQuiet,
	syncDirectory,
	writeAll,
} from "./owner-sign-in-cache.js";
import type { OwnerStoreDeps } from "./owner-store.js";

const MAX_SCOPE_LENGTH = 4096;
const KEY_INFO = "hobo-owner-sign-in-cache-key";
const generationRow = z.object({
	generation: z.string().min(1).max(512),
});

type KeptStoreSignIn = (typeof KEPT_STORE_SIGN_INS)[number];

function isKeptStoreSignIn(name: string): name is KeptStoreSignIn {
	return (KEPT_STORE_SIGN_INS as readonly string[]).includes(name);
}

export function canonicalOwnerProjectPath(cwd: string): string {
	const absolute = path.resolve(cwd);
	try {
		return realpathSync(absolute);
	} catch {
		return absolute;
	}
}

export function scopeForOwnerProject(
	family: "ci" | "cd",
	projectCanonicalPath: string,
): string {
	if (
		(family !== "ci" && family !== "cd") ||
		projectCanonicalPath.length === 0 ||
		toUSVString(projectCanonicalPath) !== projectCanonicalPath ||
		projectCanonicalPath.includes("\u0000")
	)
		throw new TypeError("owner sign-in cache: invalid scope");
	const scope = `${family}\u0000${projectCanonicalPath}`;
	if (scope.length > MAX_SCOPE_LENGTH)
		throw new TypeError("owner sign-in cache: invalid scope");
	return scope;
}

function requireScope(scope: string): string {
	const parsed = z.string().min(1).max(MAX_SCOPE_LENGTH).safeParse(scope);
	if (!parsed.success || toUSVString(parsed.data) !== parsed.data)
		throw new TypeError("owner sign-in cache: invalid scope");
	const parts = parsed.data.split("\u0000");
	if (
		parts.length !== 2 ||
		(parts[0] !== "ci" && parts[0] !== "cd") ||
		parts[1] === ""
	)
		throw new TypeError("owner sign-in cache: invalid scope");
	return parsed.data;
}

function scopeHash(scope: string): string {
	return createHash("sha256").update(scope).digest("hex");
}

function ownedByCurrentUser(uid: number): boolean {
	const current = process.getuid?.();
	return current === undefined || uid === current;
}

function hasCode(error: Error, code: string): boolean {
	return "code" in error && error.code === code;
}

function keyFromMaterial(material: string): Uint8Array {
	const input = Buffer.from(material, "utf8");
	try {
		return Buffer.from(
			hkdfSync("sha256", input, Buffer.alloc(0), KEY_INFO, 32),
		);
	} finally {
		input.fill(0);
	}
}

function guardGeneration(file: string): string | undefined {
	let info: ReturnType<typeof lstatSync>;
	try {
		info = lstatSync(file);
	} catch (error) {
		if (error instanceof Error && hasCode(error, "ENOENT")) return undefined;
		throw new OwnerSignInCacheUnavailableError(
			error instanceof Error ? error : undefined,
		);
	}
	if (
		info.isSymbolicLink() ||
		!info.isFile() ||
		(info.mode & 0o077) !== 0 ||
		!ownedByCurrentUser(info.uid)
	)
		throw new OwnerSignInCacheUnavailableError();
	let database: SqliteConnection | undefined;
	try {
		database = openSqlite(file, { readOnly: true });
		const parsed = generationRow.safeParse(
			database
				.prepare("SELECT generation FROM owner_selection WHERE id = 1")
				.get(),
		);
		if (!parsed.success) throw new OwnerSignInCacheUnavailableError();
		return parsed.data.generation;
	} catch (error) {
		if (error instanceof OwnerSignInCacheUnavailableError) throw error;
		throw new OwnerSignInCacheUnavailableError(
			error instanceof Error ? error : undefined,
		);
	} finally {
		database?.close();
	}
}

function readSealKey(file: string): Uint8Array | undefined {
	let handle: number;
	try {
		handle = openSync(
			file,
			constants.O_RDONLY | constants.O_NONBLOCK | noFollow(),
		);
	} catch (error) {
		if (error instanceof Error && hasCode(error, "ENOENT")) return undefined;
		if (error instanceof Error && hasCode(error, "ELOOP")) return undefined;
		throw new OwnerSignInCacheUnavailableError(
			error instanceof Error ? error : undefined,
		);
	}
	const key = Buffer.alloc(32);
	try {
		const info = fstatSync(handle);
		if (
			!info.isFile() ||
			(info.mode & 0o077) !== 0 ||
			!ownedByCurrentUser(info.uid) ||
			info.nlink !== 1 ||
			info.size !== 32
		)
			throw new OwnerSignInCacheUnavailableError();
		if (readSync(handle, key, 0, 32, 0) !== 32)
			throw new OwnerSignInCacheUnavailableError();
		return key;
	} catch (error) {
		key.fill(0);
		if (error instanceof OwnerSignInCacheUnavailableError) throw error;
		throw new OwnerSignInCacheUnavailableError(
			error instanceof Error ? error : undefined,
		);
	} finally {
		closeSync(handle);
	}
}

function createSealKey(directory: string, file: string): Uint8Array {
	const key = randomBytes(32);
	const temporary = path.join(
		directory,
		`.${randomBytes(16).toString("hex")}.tmp`,
	);
	let handle: number | undefined;
	try {
		handle = openSync(
			temporary,
			constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | noFollow(),
			0o600,
		);
		writeAll(handle, key);
		fsyncSync(handle);
	} catch (error) {
		key.fill(0);
		if (handle !== undefined) closeSync(handle);
		removeQuiet(temporary);
		if (error instanceof OwnerSignInCacheUnavailableError) throw error;
		throw new OwnerSignInCacheUnavailableError();
	}
	if (handle === undefined) {
		key.fill(0);
		throw new OwnerSignInCacheUnavailableError();
	}
	closeSync(handle);
	try {
		linkSync(temporary, file);
	} catch (error) {
		removeQuiet(temporary);
		try {
			if (error instanceof Error && hasCode(error, "EEXIST")) {
				const existing = readSealKey(file);
				if (existing !== undefined) return existing;
			}
		} finally {
			key.fill(0);
		}
		throw new OwnerSignInCacheUnavailableError();
	}
	removeQuiet(temporary);
	syncDirectory(directory);
	return key;
}

function machineSealKey(directory: string, scope: string): Uint8Array {
	const file = path.join(directory, `${scopeHash(scope)}.seal-key`);
	return readSealKey(file) ?? createSealKey(directory, file);
}

export function adoptOwnerSignInCache(scope: string, generation: string): void {
	const checked = requireScope(scope);
	const directory = ownerSignInCacheDirectory();
	const file = path.join(directory, `${scopeHash(checked)}.seal-key`);
	const key = readSealKey(file);
	if (!key) return;
	try {
		const entries = ownerSignInCache({
			scope: checked,
			sealingKey: key,
		}).unseal();
		if (entries) {
			const sealingKey = keyFromMaterial(generation);
			try {
				ownerSignInCache({ scope: checked, sealingKey }).seal(entries);
			} finally {
				sealingKey.fill(0);
			}
		}
		removeQuiet(file);
		syncDirectory(directory);
	} finally {
		key.fill(0);
	}
}

export function deriveOwnerSignInCacheKey(scope: string): Uint8Array {
	const checked = requireScope(scope);
	const directory = ownerSignInCacheDirectory();
	const generation = guardGeneration(
		path.join(directory, `${scopeHash(checked)}.sqlite`),
	);
	if (generation !== undefined) return keyFromMaterial(generation);
	return machineSealKey(directory, checked);
}

function withSealingKey<T>(scope: string, use: (key: Uint8Array) => T): T {
	const sealingKey = deriveOwnerSignInCacheKey(scope);
	try {
		return use(sealingKey);
	} finally {
		sealingKey.fill(0);
	}
}

export function loadOwnerSignInCache(
	scope: string,
): OwnerSignInEntries | undefined {
	const checked = requireScope(scope);
	return withSealingKey(checked, (sealingKey) =>
		ownerSignInCache({ scope: checked, sealingKey }).unseal(),
	);
}

export function saveOwnerSignInCache(
	scope: string,
	vault: Pick<TrustedVault, "reveal" | "names">,
): void {
	const checked = requireScope(scope);
	const entries: { -readonly [Name in KeptStoreSignIn]?: string } = {};
	for (const name of vault.names()) {
		if (!isKeptStoreSignIn(name)) continue;
		const value = vault.reveal(name);
		if (value === undefined || value.length === 0) continue;
		entries[name] = value;
	}
	withSealingKey(checked, (sealingKey) => {
		ownerSignInCache({ scope: checked, sealingKey }).seal(entries);
	});
}

export function clearOwnerSignInCache(scope: string): void {
	const checked = requireScope(scope);
	ownerSignInCache({
		scope: checked,
		sealingKey: new Uint8Array(32),
	}).clear();
}

export function ownerSignInCacheEnabled(
	deps: Pick<OwnerStoreDeps, "locator">,
): boolean {
	return deps.locator === undefined;
}

export function hydrateOwnerSignInCache(
	family: "ci" | "cd",
	cwd: string,
	vault: Pick<TrustedVault, "put">,
): void {
	const cached = loadOwnerSignInCache(
		scopeForOwnerProject(family, canonicalOwnerProjectPath(cwd)),
	);
	if (cached === undefined) return;
	for (const name of Object.keys(cached)) {
		if (!isKeptStoreSignIn(name)) continue;
		const value = cached[name];
		if (value !== undefined) vault.put(name, value);
	}
}

export function persistOwnerSignInCache(
	family: "ci" | "cd",
	cwd: string,
	vault: Pick<TrustedVault, "reveal" | "names">,
): void {
	saveOwnerSignInCache(
		scopeForOwnerProject(family, canonicalOwnerProjectPath(cwd)),
		vault,
	);
}
