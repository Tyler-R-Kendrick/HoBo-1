import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { parseBudgetPolicyDocumentJson } from "@hobo/core";
import { checkCdOperatorHost } from "./_generated/cue/hobo/parse.js";
import type { CdOperatorGrant } from "./_generated/cue/hobo/types.js";

export { resolveAwsCredential } from "@hobo-labs/platform-sdk/providers/prebuilt";

export function parseProductionGrants(raw: string, tenant: string) {
	if (!raw || Buffer.byteLength(raw) > 1048576) return;
	try {
		const result = checkCdOperatorHost(parseBudgetPolicyDocumentJson(raw));
		if (!result.ok || result.value.tenant !== tenant) return;
		const { grants, origin } = result.value;
		if (
			grants.length > 1024 ||
			new URL(origin).origin !== origin ||
			new Set(grants.map((grant) => grant.sessionDigest)).size !== grants.length
		)
			return;
		return { origin, grants };
	} catch {
		return;
	}
}

export function activeProductionGrant(grant: CdOperatorGrant, now: number) {
	return (
		grant.issuedAt <= now &&
		now < grant.expiresAt &&
		grant.expiresAt - grant.issuedAt <= 900000
	);
}

export async function readProductionFile(path: string, maxBytes = 262144) {
	const file = await open(
		path,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	);
	try {
		const stat = await file.stat();
		if (
			!stat.isFile() ||
			stat.nlink !== 1 ||
			stat.size > maxBytes ||
			stat.mode & 0o077 ||
			(process.getuid && process.getuid() !== stat.uid) ||
			(await realpath(path)) !== path
		)
			throw new Error("Invalid CD release input configuration.");
		const bytes = Buffer.alloc(stat.size + 1);
		const { bytesRead } = await file.read(bytes);
		if (bytesRead !== stat.size)
			throw new Error("Invalid CD release input configuration.");
		return bytes.subarray(0, bytesRead);
	} finally {
		await file.close();
	}
}
