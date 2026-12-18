import {
	createCipheriv,
	createDecipheriv,
	createHash,
	hkdfSync,
	randomBytes,
} from "node:crypto";
import {
	closeSync,
	constants,
	existsSync,
	fstatSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	opendirSync,
	openSync,
	readFileSync,
	realpathSync,
	renameSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { toUSVString } from "node:util";

import { z } from "zod";

import { KEPT_STORE_SIGN_INS } from "./owner-channel.js";

const IV_BYTES = 12;
const TAG_BYTES = 16;
const MAX_SCOPE_LENGTH = 4096;
const MAX_VALUE_LENGTH = 8192;
const MAX_SEALED_LENGTH = 120_000;
const MAX_FILE_BYTES = 140_000;
const SEALING_INFO = "hobo-owner-sign-in-cache";
const BASE64URL = /^[A-Za-z0-9_-]+$/u;
const KEPT_NAMES: ReadonlySet<string> = new Set(KEPT_STORE_SIGN_INS);

export type KeptStoreSignIn = (typeof KEPT_STORE_SIGN_INS)[number];

export type OwnerSignInEntries = {
	readonly [Name in KeptStoreSignIn]?: string;
};

export interface OwnerSignInCacheOptions {
	readonly scope: string;
	readonly sealingKey: Uint8Array;
}

type SelectionReadOptions = { readonly strict?: boolean };
type Selection = Readonly<Record<string, string>>;
export interface OwnerSignInCache {
	sealSelection(entries: OwnerSignInEntries, settings: Selection): void;
	unsealSelection(
		options?: SelectionReadOptions,
	): Readonly<{ entries: OwnerSignInEntries; settings: Selection }> | undefined;
	seal(entries: OwnerSignInEntries): void;
	unseal(): OwnerSignInEntries | undefined;
	clear(): void;
}

interface OwnerSignInCachePlaintext {
	readonly v: 1;
	readonly entries: Readonly<Record<string, string>>;
	readonly settings?: Selection | undefined;
}

interface OwnerSignInCacheFile {
	readonly v: 1;
	readonly sealed: string;
}

const secretValue = z.string().min(1).max(MAX_VALUE_LENGTH);
const cacheFileSchema = z.strictObject({
	v: z.literal(1),
	sealed: z.string().regex(BASE64URL).min(40).max(MAX_SEALED_LENGTH),
});
const selectionSchema = z.discriminatedUnion("HOBO_SECRET_STORE", [
	z.strictObject({
		HOBO_SECRET_STORE: z.literal("bitwarden"),
		BWS_SERVER: z.enum(["us", "eu"]),
		BITWARDEN_SERVER_URL: secretValue.optional(),
		BWS_PROJECT_ID: secretValue.optional(),
		BWS_ORGANIZATION_ID: secretValue.optional(),
		BITWARDEN_COLLECTION_ID: secretValue.optional(),
		BITWARDEN_STORAGE: z.enum(["vault", "secrets-manager"]).optional(),
		BITWARDEN_DEVICE_ID: secretValue.optional(),
	}),
	z.strictObject({
		HOBO_SECRET_STORE: z.literal("infisical"),
		INFISICAL_PROJECT_ID: secretValue,
		INFISICAL_ENVIRONMENT: secretValue.optional(),
		INFISICAL_SECRET_PATH: secretValue.optional(),
		INFISICAL_SITE_URL: secretValue.optional(),
	}),
	z.strictObject({
		HOBO_SECRET_STORE: z.literal("1password"),
		OP_VAULT_ID: secretValue,
		OP_CONNECT_HOST: secretValue.optional(),
		OP_ACCOUNT: secretValue.optional(),
		OP_SERVICE_ACCOUNT_EXPIRES_AT: secretValue.optional(),
	}),
]);
const settingsSchema = z
	.record(z.string(), secretValue)
	.refine((value) => selectionSchema.safeParse(value).success);
const plaintextSchema = z.strictObject({
	v: z.literal(1),
	entries: z.record(z.string(), secretValue),
	settings: settingsSchema.optional(),
});

function matchesSelection(settings: Selection, entries: OwnerSignInEntries) {
	const names = Object.keys(entries);
	switch (settings.HOBO_SECRET_STORE) {
		case "infisical":
			return names.length === 1 && !!entries.INFISICAL_TOKEN;
		case "1password":
			return (
				names.length === 1 &&
				(settings.OP_CONNECT_HOST
					? !!entries.OP_CONNECT_TOKEN
					: !!entries.OP_SERVICE_ACCOUNT_TOKEN)
			);
		case "bitwarden":
			return settings.BITWARDEN_STORAGE === "vault"
				? names.length === 3 &&
						!!entries.BW_CLIENTID &&
						!!entries.BW_CLIENTSECRET &&
						!!entries.BITWARDEN_ORG_KEY
				: names.length === 1 && !!entries.BWS_ACCESS_TOKEN;
		default:
			return false;
	}
}

export class OwnerSelectionInvalidError extends Error {
	readonly code = "HOBO_OWNER_SELECTION_INVALID";

	constructor() {
		super("The saved owner selection could not be verified.");
		this.name = "OwnerSelectionInvalidError";
	}
}

const transientCacheCode = z.enum([
	"EAGAIN",
	"EBUSY",
	"EINTR",
	"EMFILE",
	"ENFILE",
	"SQLITE_BUSY",
]);

export class OwnerSignInCacheUnavailableError extends Error {
	readonly code: z.infer<typeof transientCacheCode> | undefined;

	constructor(failure?: Error) {
		super(
			"The owner sign-in cache is unavailable; the sign-in was not stored.",
		);
		this.name = "OwnerSignInCacheUnavailableError";
		if (failure instanceof Error && "code" in failure) {
			this.code =
				failure.code === "ERR_SQLITE_ERROR" &&
				"errcode" in failure &&
				failure.errcode === 5
					? "SQLITE_BUSY"
					: transientCacheCode.safeParse(failure.code).data;
		}
	}
}

function isKeptStoreSignIn(name: string): name is KeptStoreSignIn {
	return KEPT_NAMES.has(name);
}

function collectEntries(
	entries: OwnerSignInEntries,
): ReadonlyArray<readonly [KeptStoreSignIn, string]> {
	const collected: Array<readonly [KeptStoreSignIn, string]> = [];
	for (const name of Object.keys(entries)) {
		if (!isKeptStoreSignIn(name))
			throw new TypeError("owner sign-in cache: invalid entry");
		const parsed = secretValue.safeParse(entries[name]);
		if (!parsed.success)
			throw new TypeError("owner sign-in cache: invalid entry");
		collected.push([name, parsed.data]);
	}
	collected.sort(
		(left, right) =>
			KEPT_STORE_SIGN_INS.indexOf(left[0]) -
			KEPT_STORE_SIGN_INS.indexOf(right[0]),
	);
	return collected;
}

function plaintextFrom(entries: OwnerSignInEntries): OwnerSignInCachePlaintext {
	return { v: 1, entries: Object.fromEntries(collectEntries(entries)) };
}

function entriesFrom(
	plaintext: OwnerSignInCachePlaintext,
): OwnerSignInEntries | undefined {
	const restored = Object.entries(plaintext.entries);
	if (!restored.every(([name]) => isKeptStoreSignIn(name))) return undefined;
	return Object.freeze(Object.fromEntries(restored));
}

function deriveKey(sealingKey: Uint8Array): Buffer {
	return Buffer.from(
		hkdfSync("sha256", sealingKey, Buffer.alloc(0), SEALING_INFO, 32),
	);
}

function withDerivedKey<T>(sealingKey: Uint8Array, use: (key: Buffer) => T): T {
	const material = Buffer.from(sealingKey);
	const key = deriveKey(material);
	try {
		return use(key);
	} finally {
		material.fill(0);
		key.fill(0);
	}
}

function sealPlaintext(
	key: Buffer,
	scope: string,
	plaintext: OwnerSignInCachePlaintext,
): string {
	const plain = Buffer.from(JSON.stringify(plaintext), "utf8");
	try {
		const iv = randomBytes(IV_BYTES);
		const cipher = createCipheriv("aes-256-gcm", key, iv);
		cipher.setAAD(Buffer.from(scope));
		const body = Buffer.concat([cipher.update(plain), cipher.final()]);
		try {
			return Buffer.concat([iv, body, cipher.getAuthTag()]).toString(
				"base64url",
			);
		} finally {
			body.fill(0);
		}
	} finally {
		plain.fill(0);
	}
}

function openSealed(
	key: Buffer,
	scope: string,
	sealed: string,
): OwnerSignInCachePlaintext | undefined {
	if (
		sealed.length < 40 ||
		sealed.length > MAX_SEALED_LENGTH ||
		!BASE64URL.test(sealed)
	)
		return undefined;
	const raw = Buffer.from(sealed, "base64url");
	if (
		raw.byteLength <= IV_BYTES + TAG_BYTES ||
		raw.toString("base64url") !== sealed
	)
		return undefined;
	try {
		const decipher = createDecipheriv(
			"aes-256-gcm",
			key,
			raw.subarray(0, IV_BYTES),
		);
		decipher.setAAD(Buffer.from(scope));
		decipher.setAuthTag(raw.subarray(raw.byteLength - TAG_BYTES));
		const plain = Buffer.concat([
			decipher.update(raw.subarray(IV_BYTES, raw.byteLength - TAG_BYTES)),
			decipher.final(),
		]);
		try {
			return plaintextSchema.safeParse(JSON.parse(plain.toString("utf8"))).data;
		} finally {
			plain.fill(0);
		}
	} catch {
		return undefined;
	}
}

function stateDirectory(): string {
	const configured = process.env.XDG_STATE_HOME;
	const state =
		configured !== undefined && configured !== ""
			? configured
			: path.join(homedir(), ".local", "state");
	return path.resolve(state, "hobo", "owner-write-guards");
}

function cacheFileName(scope: string): string {
	return `${createHash("sha256").update(scope).digest("hex")}.sign-ins`;
}

function ownedByCurrentUser(uid: number): boolean {
	const current = process.getuid?.();
	return current === undefined || uid === current;
}

export function noFollow(): number {
	const flag = z.number().int().positive().safeParse(constants.O_NOFOLLOW);
	if (!flag.success) throw new OwnerSignInCacheUnavailableError();
	return flag.data;
}

function readOnlyTempMask(directory: string, marker: string): boolean {
	if (process.platform !== "linux" || directory !== "/tmp") return false;
	const root = lstatSync(directory);
	const mask = lstatSync(marker);
	if (
		!root.isDirectory() ||
		(root.uid !== 0 && root.uid !== lstatSync("/").uid) ||
		(root.mode & 0o7777) !== 0o1777 ||
		!mask.isDirectory() ||
		(mask.mode & 0o7777) !== 0o555 ||
		mask.uid !== process.getuid?.() ||
		mask.dev === root.dev ||
		mask.ino !== 1 ||
		mask.nlink !== 2
	)
		return false;
	const entries = readFileSync("/proc/self/mountinfo", "utf8")
		.split("\n")
		.map((line) => line.split(" "))
		.filter((fields) => fields[4] === marker);
	const [mount] = entries;
	if (
		!mount ||
		entries.length !== 1 ||
		mount[3] !== "/" ||
		mount[mount.indexOf("-") + 1] !== "tmpfs" ||
		!["ro", "nodev", "nosuid"].every((flag) =>
			mount[5]?.split(",").includes(flag),
		)
	)
		return false;
	const contents = opendirSync(marker);
	try {
		return contents.readSync() === null;
	} finally {
		contents.closeSync();
	}
}

function hasGitMetadata(directory: string): boolean {
	const marker = path.join(directory, ".git");
	if (
		lstatSync(marker, { throwIfNoEntry: false }) &&
		!readOnlyTempMask(directory, marker)
	)
		return true;
	return ["HEAD", "objects", "refs"].every(
		(name) =>
			lstatSync(path.join(directory, name), { throwIfNoEntry: false }) !==
			undefined,
	);
}

function assertOutsideGit(start: string): void {
	let current = start;
	for (;;) {
		if (hasGitMetadata(current)) throw new OwnerSignInCacheUnavailableError();
		const parent = path.dirname(current);
		if (parent === current) return;
		current = parent;
	}
}

function nearestExisting(directory: string): string {
	let current = directory;
	for (;;) {
		try {
			lstatSync(current);
			return current;
		} catch (error) {
			if (
				!(error instanceof Error && "code" in error && error.code === "ENOENT")
			)
				throw new OwnerSignInCacheUnavailableError(
					error instanceof Error ? error : undefined,
				);
		}
		const parent = path.dirname(current);
		if (parent === current) return current;
		current = parent;
	}
}

function assertSafeDirectoryChain(directory: string): void {
	const uid = process.getuid?.();
	let current = realpathSync(directory);
	const rootOwner = lstatSync(path.parse(current).root).uid;
	for (;;) {
		const info = lstatSync(current);
		const parent = path.dirname(current);
		if (
			info.isSymbolicLink() ||
			!info.isDirectory() ||
			(uid !== undefined &&
				info.uid !== uid &&
				info.uid !== 0 &&
				info.uid !== rootOwner) ||
			((info.mode & 0o022) !== 0 && (info.mode & 0o1000) === 0)
		)
			throw new OwnerSignInCacheUnavailableError();
		if (parent === current) return;
		current = parent;
	}
}

export function syncDirectory(directory: string): void {
	const handle = openSync(directory, constants.O_RDONLY | noFollow());
	try {
		fsyncSync(handle);
	} finally {
		closeSync(handle);
	}
}

function ensureDirectory(): string {
	const directory = stateDirectory();
	try {
		const existing = nearestExisting(directory);
		const resolvedExisting = realpathSync(existing);
		assertOutsideGit(resolvedExisting);
		assertOutsideGit(directory);
		if (existing === directory && lstatSync(directory).isSymbolicLink())
			throw new OwnerSignInCacheUnavailableError();
		mkdirSync(directory, { recursive: true, mode: 0o700 });
		const info = lstatSync(directory);
		if (
			info.isSymbolicLink() ||
			!info.isDirectory() ||
			(info.mode & 0o077) !== 0 ||
			!ownedByCurrentUser(info.uid)
		)
			throw new OwnerSignInCacheUnavailableError();
		const resolved = realpathSync(directory);
		if (path.basename(resolved) !== "owner-write-guards")
			throw new OwnerSignInCacheUnavailableError();
		assertOutsideGit(resolved);
		assertSafeDirectoryChain(resolved);
		syncDirectory(resolved);
		return resolved;
	} catch (error) {
		if (error instanceof OwnerSignInCacheUnavailableError) throw error;
		throw new OwnerSignInCacheUnavailableError(
			error instanceof Error ? error : undefined,
		);
	}
}

function assertReplaceable(file: string): void {
	try {
		const info = lstatSync(file);
		if (
			info.isSymbolicLink() ||
			!info.isFile() ||
			!ownedByCurrentUser(info.uid)
		)
			throw new OwnerSignInCacheUnavailableError();
	} catch (error) {
		if (error instanceof OwnerSignInCacheUnavailableError) throw error;
		if (error instanceof Error && "code" in error && error.code === "ENOENT")
			return;
		throw new OwnerSignInCacheUnavailableError();
	}
}

export function writeAll(handle: number, body: Buffer): void {
	let offset = 0;
	while (offset < body.length) {
		const wrote = writeSync(handle, body, offset, body.length - offset);
		if (wrote <= 0) throw new OwnerSignInCacheUnavailableError();
		offset += wrote;
	}
}

export function removeQuiet(file: string): void {
	try {
		unlinkSync(file);
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT")
			return;
		throw new OwnerSignInCacheUnavailableError();
	}
}

function replacePrivateFile(
	directory: string,
	file: string,
	body: Buffer,
): void {
	assertReplaceable(file);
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
		writeAll(handle, body);
		fsyncSync(handle);
	} catch (error) {
		if (handle !== undefined) closeSync(handle);
		removeQuiet(temporary);
		if (error instanceof OwnerSignInCacheUnavailableError) throw error;
		throw new OwnerSignInCacheUnavailableError();
	}
	if (handle === undefined) throw new OwnerSignInCacheUnavailableError();
	closeSync(handle);
	try {
		assertReplaceable(file);
		renameSync(temporary, file);
		syncDirectory(directory);
	} catch (error) {
		removeQuiet(temporary);
		if (error instanceof OwnerSignInCacheUnavailableError) throw error;
		throw new OwnerSignInCacheUnavailableError();
	}
}

function readPrivateFile(file: string): string | null | undefined {
	let handle: number;
	try {
		handle = openSync(
			file,
			constants.O_RDONLY | constants.O_NONBLOCK | noFollow(),
		);
	} catch (error) {
		if (error instanceof Error && "code" in error) {
			if (error.code === "ENOENT") return undefined;
			if (error.code === "ELOOP") return null;
		}
		throw new OwnerSignInCacheUnavailableError(
			error instanceof Error ? error : undefined,
		);
	}
	try {
		const info = fstatSync(handle);
		if (
			!info.isFile() ||
			info.nlink !== 1 ||
			(info.mode & 0o077) !== 0 ||
			!ownedByCurrentUser(info.uid) ||
			info.size === 0 ||
			info.size > MAX_FILE_BYTES
		)
			return null;
		return readFileSync(handle, "utf8");
	} finally {
		closeSync(handle);
	}
}

function readEnvelope(text: string): OwnerSignInCacheFile | undefined {
	try {
		return cacheFileSchema.safeParse(JSON.parse(text)).data;
	} catch {
		return undefined;
	}
}

function requireOptions(
	options: OwnerSignInCacheOptions,
): OwnerSignInCacheOptions {
	const scope = z
		.string()
		.min(1)
		.max(MAX_SCOPE_LENGTH)
		.safeParse(options.scope);
	if (!scope.success || toUSVString(scope.data) !== scope.data)
		throw new TypeError("owner sign-in cache: invalid scope");
	if (
		!(options.sealingKey instanceof Uint8Array) ||
		options.sealingKey.byteLength < 32
	)
		throw new Error("owner sign-in cache needs a 32-byte key");
	return { scope: scope.data, sealingKey: options.sealingKey };
}

export function ownerSignInCacheDirectory(): string {
	return ensureDirectory();
}

export function ownerSignInCache(
	options: OwnerSignInCacheOptions,
): OwnerSignInCache {
	const { scope, sealingKey } = requireOptions(options);
	const fileName = cacheFileName(scope);
	const write = (plaintext: OwnerSignInCachePlaintext) => {
		const directory = ensureDirectory();
		const sealed = withDerivedKey(sealingKey, (key) =>
			sealPlaintext(key, scope, plaintext),
		);
		const body = Buffer.from(JSON.stringify({ v: 1, sealed }), "utf8");
		if (sealed.length > MAX_SEALED_LENGTH || body.length > MAX_FILE_BYTES)
			throw new OwnerSignInCacheUnavailableError();
		replacePrivateFile(directory, path.join(directory, fileName), body);
	};
	const read = () => {
		try {
			if (!lstatSync(stateDirectory(), { throwIfNoEntry: false })) return;
			const text = readPrivateFile(path.join(ensureDirectory(), fileName));
			if (text === undefined || text === null) return text;
			const envelope = readEnvelope(text);
			if (!envelope) return null;
			return (
				withDerivedKey(sealingKey, (key) =>
					openSealed(key, scope, envelope.sealed),
				) ?? null
			);
		} catch (error) {
			if (error instanceof OwnerSignInCacheUnavailableError) throw error;
			throw new OwnerSignInCacheUnavailableError(
				error instanceof Error ? error : undefined,
			);
		}
	};
	return Object.freeze({
		seal(entries: OwnerSignInEntries) {
			write(plaintextFrom(entries));
		},
		unseal() {
			const plaintext = read();
			return plaintext && !plaintext.settings
				? entriesFrom(plaintext)
				: undefined;
		},
		sealSelection(entries: OwnerSignInEntries, settings: Selection) {
			const parsed = settingsSchema.safeParse(settings);
			const plaintext = plaintextFrom(entries);
			if (!parsed.success || !matchesSelection(parsed.data, plaintext.entries))
				throw new TypeError("Invalid store selection.");
			write({ ...plaintext, settings: parsed.data });
		},
		unsealSelection(options?: SelectionReadOptions) {
			const plaintext = read();
			if (plaintext === undefined) return;
			const entries = plaintext && entriesFrom(plaintext);
			if (
				!plaintext?.settings ||
				!entries ||
				!matchesSelection(plaintext.settings, entries)
			) {
				if (options?.strict) throw new OwnerSelectionInvalidError();
				return;
			}
			return Object.freeze({
				entries,
				settings: Object.freeze(plaintext.settings),
			});
		},
		clear(): void {
			if (!existsSync(stateDirectory())) return;
			const directory = ensureDirectory();
			removeQuiet(path.join(directory, fileName));
			syncDirectory(directory);
		},
	});
}
