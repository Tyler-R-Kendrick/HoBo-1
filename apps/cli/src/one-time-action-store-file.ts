import {
	createCipheriv,
	createDecipheriv,
	randomBytes,
	timingSafeEqual,
} from "node:crypto";
import {
	chmodSync,
	existsSync,
	linkSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";

import {
	ClaimError,
	type OneTimeActionAudit,
	type OneTimeActionRef,
	type OneTimeActionStore,
	type PutOneTimeActionInput,
	type RedeemedOneTimeAction,
	type RedeemOneTimeActionInput,
} from "@hobo/claims";

import { CLAIM_ACTION_KEY, ownerKeys } from "./owner-keys.js";

const ACTIONS_DIRECTORY = "claims/actions";
const KEY_FILE = "claims/action-key";
const REDEEMED_SUFFIX = ".redeemed";
const OWNER_ONLY = 0o600;
const OWNER_ONLY_DIR = 0o700;

type SealedRecord = {
	readonly iv: string;
	readonly tag: string;
	readonly ciphertext: string;
	readonly tenantId: string;
	readonly projectId: string;
	readonly sessionId: string;
	readonly audience: string;
	readonly expiresAt: number;
	readonly singleUse: boolean;
};

function ensureDirectory(path: string): void {
	if (!existsSync(path)) {
		mkdirSync(path, { recursive: true, mode: OWNER_ONLY_DIR });
	}
}

function loadKey(home: string): Buffer {
	const path = join(home, KEY_FILE);
	ensureDirectory(join(home, "claims"));
	if (existsSync(path)) {
		const key = Buffer.from(readFileSync(path, "utf8").trim(), "base64");
		if (key.length !== 32) {
			throw new ClaimError(
				"ONE_TIME_ACTION_REPLAYED",
				"the local one-time-action key is malformed; remove it only if you accept losing every pending claim action",
			);
		}
		return key;
	}
	const key = randomBytes(32);
	const temporary = `${path}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
	writeFileSync(temporary, key.toString("base64"), { mode: OWNER_ONLY });
	try {
		linkSync(temporary, path);
		chmodSync(path, OWNER_ONLY);
		return key;
	} catch (error) {
		// SAFETY: assertion required at this I/O or test boundary.
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		const existing = Buffer.from(readFileSync(path, "utf8").trim(), "base64");
		if (existing.length !== 32) {
			throw new ClaimError(
				"ONE_TIME_ACTION_REPLAYED",
				"the local one-time-action key is malformed; remove it only if you accept losing every pending claim action",
			);
		}
		return existing;
	} finally {
		try {
			unlinkSync(temporary);
		} catch {
			// The winning link does not require the temporary name to remain.
		}
	}
}

function safeId(id: string): string {
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(id)) {
		throw new ClaimError(
			"ONE_TIME_ACTION_REPLAYED",
			"a one-time action id must be a short opaque token, not a path",
		);
	}
	return id;
}

function constantTimeEquals(left: string, right: string): boolean {
	const a = Buffer.from(left);
	const b = Buffer.from(right);
	if (a.length !== b.length) return false;
	return timingSafeEqual(a, b);
}

export interface FileOneTimeActionStoreOptions {
	readonly home: string;

	readonly key?: string;
}

function parseKey(text: string): Buffer {
	const key = Buffer.from(text.trim(), "base64");
	if (key.length !== 32)
		throw new ClaimError(
			"ONE_TIME_ACTION_REPLAYED",
			"the one-time-action key in the secret store is malformed; replace it only if you accept losing every pending claim action",
		);
	return key;
}

export function createFileOneTimeActionStore(
	options: FileOneTimeActionStoreOptions,
): OneTimeActionStore {
	const directory = join(options.home, ACTIONS_DIRECTORY);
	ensureDirectory(directory);
	const kept = options.key ?? ownerKeys.reveal(CLAIM_ACTION_KEY);
	const key = kept !== undefined ? parseKey(kept) : loadKey(options.home);
	const localKeyFile = join(options.home, KEY_FILE);
	if (kept !== undefined && existsSync(localKeyFile)) {
		const localKey = Buffer.from(
			readFileSync(localKeyFile, "utf8").trim(),
			"base64",
		);
		if (localKey.length !== 32 || !timingSafeEqual(key, localKey))
			throw new ClaimError(
				"ONE_TIME_ACTION_REPLAYED",
				"the secret-store key does not match the existing local key; keep the original key to preserve pending claim actions",
			);
	}
	const auditLog: OneTimeActionAudit[] = [];

	const pathFor = (id: string) => join(directory, `${safeId(id)}.json`);

	return {
		async put(input: PutOneTimeActionInput): Promise<OneTimeActionRef> {
			if (input.expiresAt <= 0) {
				throw new ClaimError(
					"ONE_TIME_ACTION_EXPIRED",
					"a one-time action needs a positive expiry",
				);
			}
			const iv = randomBytes(12);
			const cipher = createCipheriv("aes-256-gcm", key, iv);
			const ciphertext = Buffer.concat([
				cipher.update(input.value, "utf8"),
				cipher.final(),
			]);
			const record: SealedRecord = {
				iv: iv.toString("base64"),
				tag: cipher.getAuthTag().toString("base64"),
				ciphertext: ciphertext.toString("base64"),
				tenantId: input.tenantId,
				projectId: input.projectId,
				sessionId: input.sessionId,
				audience: input.audience,
				expiresAt: input.expiresAt,
				singleUse: input.singleUse,
			};
			const path = pathFor(input.id);
			const temporary = `${path}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
			writeFileSync(temporary, JSON.stringify(record), {
				mode: OWNER_ONLY,
			});
			try {
				renameSync(temporary, path);
			} finally {
				try {
					unlinkSync(temporary);
				} catch {
					// renameSync already removed the temporary name.
				}
			}
			auditLog.push({ id: input.id, outcome: "stored", at: input.expiresAt });
			return {
				id: input.id,
				audience: input.audience,
				expiresAt: input.expiresAt,
			};
		},

		async redeem(
			input: RedeemOneTimeActionInput,
		): Promise<RedeemedOneTimeAction> {
			const path = pathFor(input.id);

			const deny = () => {
				auditLog.push({ id: input.id, outcome: "denied", at: input.now });
				return new ClaimError(
					"ONE_TIME_ACTION_REPLAYED",
					"this one-time action is not redeemable",
				);
			};
			if (!existsSync(path)) {
				if (existsSync(`${path}${REDEEMED_SUFFIX}`)) {
					auditLog.push({ id: input.id, outcome: "replayed", at: input.now });
					throw new ClaimError(
						"ONE_TIME_ACTION_REPLAYED",
						"this one-time action was already redeemed",
					);
				}
				throw deny();
			}
			// SAFETY: assertion required at this I/O or test boundary.
			const record = JSON.parse(readFileSync(path, "utf8")) as SealedRecord;
			if (record.expiresAt <= input.now) {
				rmSync(path, { force: true });
				auditLog.push({ id: input.id, outcome: "expired", at: input.now });
				throw new ClaimError(
					"ONE_TIME_ACTION_EXPIRED",
					"this one-time action expired; request a fresh claim action",
				);
			}
			if (
				!constantTimeEquals(record.tenantId, input.tenantId) ||
				!constantTimeEquals(record.projectId, input.projectId) ||
				!constantTimeEquals(record.sessionId, input.sessionId) ||
				!constantTimeEquals(record.audience, input.audience)
			) {
				throw deny();
			}

			let value: string;
			try {
				const decipher = createDecipheriv(
					"aes-256-gcm",
					key,
					Buffer.from(record.iv, "base64"),
				);
				decipher.setAuthTag(Buffer.from(record.tag, "base64"));
				value = Buffer.concat([
					decipher.update(Buffer.from(record.ciphertext, "base64")),
					decipher.final(),
				]).toString("utf8");
			} catch {
				throw deny();
			}

			if (record.singleUse) {
				try {
					renameSync(path, `${path}${REDEEMED_SUFFIX}`);
				} catch {
					auditLog.push({ id: input.id, outcome: "replayed", at: input.now });
					throw new ClaimError(
						"ONE_TIME_ACTION_REPLAYED",
						"this one-time action was already redeemed",
					);
				}
			}

			auditLog.push({ id: input.id, outcome: "redeemed", at: input.now });
			return { id: input.id, value };
		},

		async revoke(id: string): Promise<void> {
			rmSync(pathFor(id), { force: true });
			rmSync(`${pathFor(id)}${REDEEMED_SUFFIX}`, { force: true });
			auditLog.push({ id, outcome: "revoked", at: 0 });
		},

		async expire(now: number): Promise<number> {
			let removed = 0;
			for (const entry of readdirSync(directory)) {
				if (!entry.endsWith(".json")) continue;
				const path = join(directory, entry);
				// SAFETY: assertion required at this I/O or test boundary.
				const record = JSON.parse(readFileSync(path, "utf8")) as SealedRecord;
				if (record.expiresAt <= now) {
					rmSync(path, { force: true });
					auditLog.push({
						id: entry.replace(/\.json$/u, ""),
						outcome: "expired",
						at: now,
					});
					removed += 1;
				}
			}
			return removed;
		},

		audit(): readonly OneTimeActionAudit[] {
			return [...auditLog];
		},
	};
}
