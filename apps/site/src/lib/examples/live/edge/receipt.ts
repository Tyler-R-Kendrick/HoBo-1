import {
	isJsonObject,
	isJsonString,
	parseJsonTree,
} from "../../../json-inspect.js";
import type { Deployment } from "../actions.js";
import { type Copy, isApp, isProvider, trustedURL } from "../types.js";

const encode = new TextEncoder();
const binary = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
export async function custody(secret: string, scope: string) {
	if (!secret || secret.length < 40)
		throw Error("Receipt encryption is unavailable.");
	const key = await crypto.subtle.importKey(
		"raw",
		await crypto.subtle.digest("SHA-256", encode.encode(secret)),
		"AES-GCM",
		false,
		["encrypt", "decrypt"],
	);
	const params = (iv: Uint8Array<ArrayBuffer>) => ({
		name: "AES-GCM",
		iv,
		additionalData: encode.encode(scope),
	});
	return {
		async seal(record: Deployment) {
			const iv = crypto.getRandomValues(new Uint8Array(12));
			const data = await crypto.subtle.encrypt(
				params(iv),
				key,
				encode.encode(JSON.stringify(record)),
			);
			return btoa(String.fromCharCode(...iv, ...new Uint8Array(data)));
		},
		async open(ticket: string): Promise<Deployment | undefined> {
			if (ticket.length > 12288) return;
			try {
				const data = binary(ticket);
				const text = await crypto.subtle.decrypt(
					params(data.slice(0, 12)),
					key,
					data.slice(12),
				);
				const result = parseJsonTree(new TextDecoder().decode(text));
				if (
					!isJsonObject(result) ||
					!isJsonObject(result.copy) ||
					!isJsonString(result.claim) ||
					!isJsonString(result.token)
				)
					return;
				const {
					id,
					provider,
					kind,
					url,
					verified,
					expiresAt,
					error,
					encrypted,
				} = result.copy;
				if (
					!isJsonString(id) ||
					!isProvider(provider) ||
					(!isApp(kind) && kind !== "gateway" && kind !== "sandbox") ||
					!isJsonString(expiresAt) ||
					!(Date.parse(expiresAt) > Date.now())
				)
					return;
				const copy: Copy = {
					id,
					provider,
					kind,
					expiresAt,
					verified: verified === true,
				};
				if (encrypted === true) copy.encrypted = true;
				if (isJsonString(error)) copy.error = error;
				if (isJsonString(url)) copy.url = trustedURL(url, provider, false);
				return {
					claim: trustedURL(result.claim, provider, true),
					token: result.token,
					copy,
				};
			} catch {
				return;
			}
		},
	};
}
