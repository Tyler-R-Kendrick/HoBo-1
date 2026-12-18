import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "node:test";
import fc from "fast-check";
import type {
	KeptStoreSignIn,
	OwnerSignInEntries,
} from "../../../apps/ci/dist/owner-sign-in-cache.js";

const {
	OwnerSelectionInvalidError,
	OwnerSignInCacheUnavailableError,
	ownerSignInCache,
	ownerSignInCacheDirectory,
}: typeof import("../../../apps/ci/dist/owner-sign-in-cache.js") = await import(
	new URL("../../../apps/ci/dist/owner-sign-in-cache.js", import.meta.url).href
);

const seed = Number(process.argv[2] ?? 0x484f424f);
assert(Number.isSafeInteger(seed) && seed === (seed | 0));
const numRuns = 256;
const forms: ReadonlyArray<{
	settings: Record<string, string>;
	required: readonly KeptStoreSignIn[];
}> = [
	{
		settings: {
			HOBO_SECRET_STORE: "infisical",
			INFISICAL_PROJECT_ID: "synthetic-project",
		},
		required: ["INFISICAL_TOKEN"],
	},
	{
		settings: {
			HOBO_SECRET_STORE: "1password",
			OP_VAULT_ID: "synthetic-vault",
		},
		required: ["OP_SERVICE_ACCOUNT_TOKEN"],
	},
	{
		settings: {
			HOBO_SECRET_STORE: "1password",
			OP_VAULT_ID: "synthetic-vault",
			OP_CONNECT_HOST: "https://connect.example.test",
		},
		required: ["OP_CONNECT_TOKEN"],
	},
	{
		settings: {
			HOBO_SECRET_STORE: "bitwarden",
			BWS_SERVER: "us",
			BITWARDEN_STORAGE: "secrets-manager",
		},
		required: ["BWS_ACCESS_TOKEN"],
	},
	{
		settings: {
			HOBO_SECRET_STORE: "bitwarden",
			BWS_SERVER: "eu",
			BITWARDEN_STORAGE: "vault",
		},
		required: ["BW_CLIENTID", "BW_CLIENTSECRET", "BITWARDEN_ORG_KEY"],
	},
];

const scope = "owner-device:ci\0synthetic-project";
const key = Buffer.alloc(32, 7);
const cache = (id = scope, sealingKey: Uint8Array = key) =>
	ownerSignInCache({ scope: id, sealingKey });
const read = (id = scope, sealingKey: Uint8Array = key) =>
	cache(id, sealingKey).unsealSelection({ strict: true });
const file = (id = scope) =>
	join(
		ownerSignInCacheDirectory(),
		`${createHash("sha256").update(id).digest("hex")}.sign-ins`,
	);

function selection(index: number, suffix: string) {
	const form = forms[index];
	assert(form);
	const entries: OwnerSignInEntries = Object.fromEntries(
		form.required.map((name) => [name, `synthetic-session-${name}-${suffix}`]),
	);
	return { settings: form.settings, entries };
}

const baseline = selection(0, "baseline");
const replacement = selection(4, "replacement");
const save = (record = baseline) =>
	cache().sealSelection(record.entries, record.settings);

function allProviderCombinations() {
	const names = forms.flatMap((form) => form.required);
	let cases = 0;
	for (const { required, settings } of forms) {
		for (let mask = 0; mask < 2 ** names.length; mask++) {
			const subset = names.filter((_, index) => mask & (1 << index));
			const entries = Object.fromEntries(
				subset.map((name) => [name, `synthetic-${name}`]),
			);
			const write = () => cache().sealSelection(entries, settings);
			if (
				required.length === subset.length &&
				required.every((name) => subset.includes(name))
			) {
				write();
				assert.deepEqual(read(), { entries, settings });
				save();
			} else {
				assert.throws(write, TypeError);
			}
			assert.deepEqual(read(), baseline);
			cases++;
		}
	}
	return cases;
}

function roundTrips() {
	fc.assert(
		fc.property(
			fc.integer({ min: 0, max: forms.length - 1 }),
			fc.string({ unit: "grapheme", maxLength: 64 }),
			fc.uint8Array({ minLength: 32, maxLength: 32 }),
			(index, suffix, sealingKey) => {
				const record = selection(index, suffix);
				const ci = `owner-device:ci\0synthetic-${suffix}`;
				const cd = `owner-device:cd\0synthetic-${suffix}`;
				const rotated = Buffer.from(sealingKey);
				rotated[0] = rotated.readUInt8(0) ^ 1;
				const session = cache(ci, sealingKey);
				session.sealSelection(record.entries, record.settings);
				const first = fs.readFileSync(file(ci));
				assert(!first.includes("synthetic-session-"));
				assert.equal(session.unseal(), undefined);
				assert.deepEqual(read(ci, sealingKey), record);
				session.sealSelection(record.entries, record.settings);
				assert(!first.equals(fs.readFileSync(file(ci))));
				fs.copyFileSync(file(ci), file(cd));
				assert.throws(() => read(cd, sealingKey), OwnerSelectionInvalidError);
				assert.throws(() => read(ci, rotated), OwnerSelectionInvalidError);
				assert.deepEqual(read(ci, sealingKey), record);
				cache(cd, sealingKey).clear();
				session.clear();
				assert.equal(read(ci, sealingKey), undefined);
			},
		),
		{ seed, numRuns },
	);
}

function malformedAndTampered() {
	save();
	const path = file();
	const valid = fs.readFileSync(path);
	const envelope = JSON.parse(valid.toString("utf8"));
	const raw = Buffer.from(envelope.sealed, "base64url");
	function reject(body: string | Uint8Array) {
		fs.writeFileSync(path, body);
		assert.throws(() => read(), OwnerSelectionInvalidError);
		assert.equal(cache().unsealSelection(), undefined);
		assert.equal(cache().unseal(), undefined);
	}
	for (let bit = 0; bit < raw.length * 8; bit++) {
		const corrupted = Buffer.from(raw);
		const offset = bit >> 3;
		corrupted[offset] = corrupted.readUInt8(offset) ^ (1 << (bit % 8));
		reject(JSON.stringify({ v: 1, sealed: corrupted.toString("base64url") }));
	}
	for (let end = 0; end < valid.length; end++) reject(valid.subarray(0, end));
	reject(Buffer.alloc(140_001));
	fc.assert(
		fc.property(
			fc.uint8Array({ maxLength: 2048 }),
			fc.jsonValue({ maxDepth: 3 }),
			(bytes, field) => {
				reject(bytes);
				reject(
					JSON.stringify({
						v: 1,
						sealed: Buffer.from(bytes).toString("base64url"),
					}),
				);
				reject(
					JSON.stringify(
						Object.assign(Object.create(null), envelope, { unknown: field }),
					),
				);
			},
		),
		{ seed, numRuns },
	);
	fs.writeFileSync(path, valid);
	assert.deepEqual(read(), baseline);
	return {
		bitFlips: raw.length * 8,
		truncations: valid.length,
		oversized: 1,
		randomMalformed: 3 * numRuns,
	};
}

function unsafeFiles(home: string) {
	const path = file();
	const original = join(home, "original");
	fs.renameSync(path, original);
	const valid = fs.readFileSync(original);
	fs.symlinkSync(original, path);
	assert.throws(() => read(), OwnerSelectionInvalidError);
	assert.throws(() => save(replacement), OwnerSignInCacheUnavailableError);
	cache().clear();
	assert.deepEqual(fs.readFileSync(original), valid);
	fs.linkSync(original, path);
	assert.throws(() => read(), OwnerSelectionInvalidError);
	fs.unlinkSync(original);
	fs.chmodSync(path, 0o644);
	assert.throws(() => read(), OwnerSelectionInvalidError);
	fs.chmodSync(path, 0o600);
	assert.deepEqual(read(), baseline);
}

function failedReads() {
	let cases = 0;
	const marker = "private-synthetic-detail";
	for (const operation of [
		"lstatSync",
		"realpathSync",
		"openSync",
		"fsyncSync",
		"fstatSync",
		"readFileSync",
	] as const) {
		for (const code of [
			"EAGAIN",
			"EBUSY",
			"EINTR",
			"EMFILE",
			"ENFILE",
			"SQLITE_BUSY",
			"ERR_SQLITE_ERROR",
			"EACCES",
			marker,
		]) {
			const fault = Object.assign(new Error(marker), {
				code,
				path: marker,
				errcode: 5,
			});
			mock.method(fs, operation, () => {
				throw fault;
			});
			try {
				syncBuiltinESMExports();
				assert.throws(
					() => read(),
					(error) => {
						assert(error instanceof OwnerSignInCacheUnavailableError);
						const expected =
							code === "EACCES" || code === marker
								? undefined
								: code === "ERR_SQLITE_ERROR"
									? "SQLITE_BUSY"
									: code;
						assert.equal(error.code, expected);
						assert(!error.message.includes(marker));
						assert(!JSON.stringify(error).includes(marker));
						assert.equal(error.cause, undefined);
						return true;
					},
				);
			} finally {
				mock.restoreAll();
				syncBuiltinESMExports();
			}
			assert.deepEqual(read(), baseline);
			cases++;
		}
	}
	return cases;
}

function interruptedWrites() {
	const realWrite = fs.writeSync;
	const realRename = fs.renameSync;
	const realSync = fs.fsyncSync;
	function interrupt() {
		throw Object.assign(new Error("Synthetic failure"), { code: "EIO" });
	}
	for (const phase of [
		"partial",
		"zero",
		"partial-error",
		"file-sync",
		"rename",
		"committed",
	]) {
		save();
		let calls = 0;
		if (phase === "file-sync") {
			mock.method(fs, "fsyncSync", (fd: number) => {
				if (!fs.fstatSync(fd).isFile()) return realSync(fd);
				calls++;
				interrupt();
			});
		} else if (phase === "rename" || phase === "committed") {
			mock.method(fs, "renameSync", (from: string, to: string) => {
				if (phase === "committed") realRename(from, to);
				calls++;
				interrupt();
			});
		} else {
			mock.method(
				fs,
				"writeSync",
				(fd: number, body: Uint8Array, offset: number, length: number) => {
					calls++;
					if (phase === "zero") return 0;
					if (phase === "partial-error" && calls > 1) interrupt();
					return realWrite(fd, body, offset, Math.min(length, 7));
				},
			);
		}
		try {
			syncBuiltinESMExports();
			if (phase === "partial") save(replacement);
			else
				assert.throws(
					() => save(replacement),
					OwnerSignInCacheUnavailableError,
				);
		} finally {
			mock.restoreAll();
			syncBuiltinESMExports();
		}
		assert(calls > 0);
		assert.deepEqual(
			read(),
			phase === "partial" || phase === "committed" ? replacement : baseline,
		);
		assert.equal(fs.readdirSync(ownerSignInCacheDirectory()).length, 1);
		save();
		assert.deepEqual(read(), baseline);
	}
}

const originalState = process.env.XDG_STATE_HOME;
const home = fs.mkdtempSync(join(tmpdir(), "hobo-session-cache-"));
try {
	process.env.XDG_STATE_HOME = home;
	assert.equal(
		ownerSignInCacheDirectory(),
		join(fs.realpathSync(home), "hobo", "owner-write-guards"),
	);
	save();
	const providerMasks = allProviderCombinations();
	roundTrips();
	const malformed = malformedAndTampered();
	unsafeFiles(home);
	const readFaults = failedReads();
	interruptedWrites();
	console.log(
		JSON.stringify({
			seed,
			providerMasks,
			roundTrips: numRuns,
			...malformed,
			unsafeFiles: 3,
			readFaults,
			writeFaults: 6,
		}),
	);
} finally {
	if (originalState === undefined) delete process.env.XDG_STATE_HOME;
	else process.env.XDG_STATE_HOME = originalState;
	fs.rmSync(home, { recursive: true, force: true });
}
