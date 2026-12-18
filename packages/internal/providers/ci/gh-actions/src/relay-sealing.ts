import {
	createCipheriv,
	createDecipheriv,
	hkdfSync,
	randomBytes,
} from "node:crypto";
import type { JsonValue } from "@bufbuild/protobuf";
import { z } from "zod";

export type RelaySealedPayload = Readonly<
	Record<string, string | number | readonly string[]>
>;

export type RelaySealer = Readonly<{
	seal(kind: string, payload: RelaySealedPayload): string;
	unseal(kind: string, sealed: string): JsonValue | undefined;
}>;

const IV_BYTES = 12;
const TAG_BYTES = 16;
const BASE64URL = /^[A-Za-z0-9_-]+$/u;

export function createRelaySealer(options: {
	readonly sealingKey: Uint8Array;
	readonly info: string;
	readonly maxSealedLength: number;
}): RelaySealer {
	if (options.sealingKey.byteLength < 32)
		throw new Error("relay sealing needs a 32-byte key");
	const key = Buffer.from(
		hkdfSync("sha256", options.sealingKey, Buffer.alloc(0), options.info, 32),
	);
	return Object.freeze({
		seal(kind: string, payload: RelaySealedPayload): string {
			const iv = randomBytes(IV_BYTES);
			const cipher = createCipheriv("aes-256-gcm", key, iv);
			cipher.setAAD(Buffer.from(kind));
			const body = Buffer.concat([
				cipher.update(JSON.stringify(payload), "utf8"),
				cipher.final(),
			]);
			return Buffer.concat([iv, body, cipher.getAuthTag()]).toString(
				"base64url",
			);
		},
		unseal(kind: string, sealed: string): JsonValue | undefined {
			if (
				sealed.length < 40 ||
				sealed.length > options.maxSealedLength ||
				!BASE64URL.test(sealed)
			)
				return undefined;
			const raw = Buffer.from(sealed, "base64url");
			if (raw.byteLength <= IV_BYTES + TAG_BYTES) return undefined;
			try {
				const decipher = createDecipheriv(
					"aes-256-gcm",
					key,
					raw.subarray(0, IV_BYTES),
				);
				decipher.setAAD(Buffer.from(kind));
				decipher.setAuthTag(raw.subarray(raw.byteLength - TAG_BYTES));
				const plain = Buffer.concat([
					decipher.update(raw.subarray(IV_BYTES, raw.byteLength - TAG_BYTES)),
					decipher.final(),
				]).toString("utf8");
				return z.json().parse(JSON.parse(plain));
			} catch {
				return undefined;
			}
		},
	});
}
