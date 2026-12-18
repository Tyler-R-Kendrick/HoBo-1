import { createHash, timingSafeEqual } from "node:crypto";

export type SecretMaterial = string | Uint8Array;

function digestToFixedLength(material: SecretMaterial): Buffer {
	return createHash("sha256").update(material).digest();
}

export function constantTimeEqual(
	left: SecretMaterial | undefined,
	right: SecretMaterial | undefined,
): boolean {
	if (left === undefined || right === undefined) return left === right;
	return timingSafeEqual(digestToFixedLength(left), digestToFixedLength(right));
}
