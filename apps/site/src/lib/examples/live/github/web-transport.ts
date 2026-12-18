import type { createGithubAppTransport } from "@hobo/ci-gh-actions";
import {
	isJsonObject,
	isJsonString,
	parseJsonTree,
} from "../../../json-inspect.js";

function base64url(bytes: Uint8Array) {
	return btoa(String.fromCharCode(...bytes))
		.replaceAll("+", "-")
		.replaceAll("/", "_")
		.replace(/=+$/, "");
}
const encode = (text: string) => new TextEncoder().encode(text);

async function importKey(pem: string) {
	pem = pem.trim();
	const match =
		/^-----BEGIN (RSA PRIVATE KEY|PRIVATE KEY)-----([a-z0-9+/=\s]+)-----END \1-----$/iu.exec(
			pem,
		);
	if (!match?.[2]) throw Error("Invalid GitHub App key.");
	const rsa = match[1] === "RSA PRIVATE KEY";
	const raw = Uint8Array.from(atob(match[2]), (c) => c.charCodeAt(0));
	const length = (n: number) => [0x82, n >> 8, n & 255];
	if (raw.length < 256 || raw.length > 16384)
		throw new Error("Invalid GitHub App key.");
	const bytes = rsa
		? Uint8Array.of(
				0x30,
				...length(raw.length + 22),
				2,
				1,
				0,
				0x30,
				0x0d,
				6,
				9,
				0x2a,
				0x86,
				0x48,
				0x86,
				0xf7,
				0x0d,
				1,
				1,
				1,
				5,
				0,
				4,
				...length(raw.length),
				...raw,
			)
		: raw;
	try {
		return await crypto.subtle.importKey(
			"pkcs8",
			bytes,
			{ name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
			false,
			["sign"],
		);
	} finally {
		raw.fill(0);
		bytes.fill(0);
	}
}

export async function webTransport({
	appId,
	privateKey,
	fetch: send = fetch,
	now = Date.now,
}: Parameters<typeof createGithubAppTransport>[0]) {
	const key = await importKey(privateKey);
	async function jwt() {
		const iat = Math.floor(now() / 1000) - 60;
		const claims = base64url(
			encode(JSON.stringify({ iss: appId, iat, exp: iat + 600 })),
		);
		const input =
			base64url(encode(JSON.stringify({ alg: "RS256", typ: "JWT" }))) +
			"." +
			claims;
		const signature = await crypto.subtle.sign(
			"RSASSA-PKCS1-v1_5",
			key,
			encode(input),
		);
		return input + "." + base64url(new Uint8Array(signature));
	}
	function request(path: string, auth: string, method = "GET", body?: string) {
		const url = new URL("https://api.github.com" + path);
		if (url.origin !== "https://api.github.com" || !path.startsWith("/"))
			throw Error("Invalid GitHub endpoint.");
		return send(url.href, {
			method,
			body,
			redirect: "error",
			credentials: "omit",
			referrerPolicy: "no-referrer",
			cache: "no-store",
			signal: AbortSignal.timeout(15000),
			headers: {
				Authorization: "Bearer " + auth,
				Accept: "application/vnd.github+json",
				"X-GitHub-Api-Version": "2026-03-10",
				"Content-Type": "application/json",
			},
		});
	}
	let cached: { id: number; token: string; expires: number } | undefined;
	async function installationToken(id: number) {
		if (!Number.isSafeInteger(id) || id < 1)
			throw Error("Invalid installation.");
		if (cached?.id === id && cached.expires > now() + 60000)
			return cached.token;
		const reply = await request(
			"/app/installations/" + id + "/access_tokens",
			await jwt(),
			"POST",
			"{}",
		);
		const data = parseJsonTree(await reply.text());
		if (
			!reply.ok ||
			!isJsonObject(data) ||
			!isJsonString(data.token) ||
			!data.token ||
			!isJsonString(data.expires_at) ||
			!(Date.parse(data.expires_at) > now())
		)
			throw Error("Check GitHub App access.");
		cached = { id, token: data.token, expires: Date.parse(data.expires_at) };
		return data.token;
	}
	return {
		installationToken,
		async appRequest(path: string) {
			if (!/^\/app\/installations\/\d+$/.test(path))
				throw Error("Invalid GitHub installation.");
			return request(path, await jwt());
		},
		async request(id: number, path: string, method = "GET", body?: string) {
			if (!path.startsWith("/repos/"))
				throw Error("Invalid GitHub repository.");
			const response = await request(
				path,
				await installationToken(id),
				method,
				body,
			);
			if (response.status === 401) cached = undefined;
			return response;
		},
	};
}
