import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
export function createHash(algorithm: string) {
	if (algorithm !== "sha256") throw new Error("Unsupported hash");
	const hash = sha256.create();
	return {
		update(data: string | Uint8Array) {
			hash.update(
				data instanceof Uint8Array ? data : new TextEncoder().encode(data),
			);
			return this;
		},
		digest(format?: string) {
			const bytes = hash.digest();
			if (!format) return bytes;
			if (format === "hex") return bytesToHex(bytes);
			throw new Error("Unsupported encoding");
		},
	};
}
