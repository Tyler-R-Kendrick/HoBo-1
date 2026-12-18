import { createHash } from "node:crypto";
import type { JsonValue } from "@hobo/core/json";
import { isJsonArray, isJsonObject, isJsonString } from "@hobo/core/json-value";

export type NetlifyReleaseFile = Readonly<{
	path: string;
	size: number;
	sha256: string;
}>;

type Asset = NetlifyReleaseFile &
	Readonly<{
		body: Uint8Array<ArrayBuffer>;
		sha1: string;
	}>;

export type ReleaseFailure = "conflict" | "unavailable" | "unknown" | "denied";

export class ReleaseError extends Error {
	constructor(readonly status: ReleaseFailure) {
		super(status);
	}
}

export function conflict(): never {
	throw new ReleaseError("conflict");
}

export function identifier(value: string) {
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(value)) conflict();
	return value;
}

export function snapshotFiles(files: ReadonlyMap<string, Uint8Array>) {
	if (!files.size || files.size > 10000) conflict();
	const assets = new Map<string, Asset>();
	const digests = new Map<string, Asset>();
	const paths = new Set([...files.keys()].map((name) => name.toLowerCase()));
	if (paths.size !== files.size) conflict();
	let remaining = 256 * 1024 * 1024;
	for (const path of [...files.keys()].sort()) {
		const data = files.get(path);
		if (
			!data ||
			data.byteLength > 64 * 1024 * 1024 ||
			data.byteLength > remaining ||
			path.length > 240 ||
			path
				.toLowerCase()
				.split("/")
				.some(
					(part, i, parts) =>
						!/^[a-z0-9_@][a-z0-9_.@+ -]*$/u.test(part) ||
						/[. ]$/u.test(part) ||
						(i > 0 && paths.has(parts.slice(0, i).join("/"))),
				)
		)
			conflict();
		remaining -= data.byteLength;
		const body = Uint8Array.from(data);
		const sha1 = createHash("sha1").update(body).digest("hex");
		const sha256 = `sha256:${createHash("sha256").update(body).digest("hex")}`;
		const asset = { path, body, sha1, sha256, size: body.byteLength };
		const previous = digests.get(sha1);
		if (previous && previous.sha256 !== sha256) conflict();
		digests.set(sha1, asset);
		assets.set(`/${path}`, asset);
	}
	const evidence = [...assets.values()].map(({ path, size, sha256 }) =>
		Object.freeze({ path, size, sha256 }),
	);
	return {
		evidence: Object.freeze(evidence),
		manifest: Object.fromEntries(
			[...assets].map(([path, asset]) => [path, asset.sha1]),
		),
		missing(required: JsonValue | undefined) {
			if (!isJsonArray(required) || required.length > assets.size) conflict();
			const missing = new Set<Asset>();
			for (const sha of required) {
				const asset = isJsonString(sha) && digests.get(sha);
				if (!asset) conflict();
				missing.add(asset);
			}
			return missing;
		},
		verifyInventory(entries: JsonValue, deployId: string) {
			if (!isJsonArray(entries)) throw new ReleaseError("unknown");
			const expected = new Map(assets);
			for (const item of entries) {
				if (!isJsonObject(item) || !isJsonString(item.path)) conflict();
				const asset = expected.get(item.path);
				if (
					!asset ||
					item.size !== asset.size ||
					item.sha !== asset.sha1 ||
					(item.deploy_id !== undefined && item.deploy_id !== deployId)
				)
					conflict();
				expected.delete(item.path);
			}
			if (expected.size) conflict();
		},
	};
}

export function encodedPath(path: string) {
	return path.split("/").map(encodeURIComponent).join("/");
}

export async function verifyServed(
	fetchImpl: typeof globalThis.fetch,
	origin: string,
	files: readonly NetlifyReleaseFile[],
) {
	for (const file of files) {
		const response = await fetchImpl(`${origin}/${encodedPath(file.path)}`, {
			method: "GET",
			headers: { "accept-encoding": "identity" },
			credentials: "omit",
			redirect: "manual",
			cache: "no-store",
			signal: AbortSignal.timeout(15000),
		});
		const encoding = response.headers.get("content-encoding") ?? "identity";
		if (
			response.status !== 200 ||
			response.redirected ||
			encoding.toLowerCase() !== "identity"
		) {
			await response.body?.cancel();
			throw new ReleaseError("unknown");
		}
		const digest = createHash("sha256");
		let size = 0;
		const reader = response.body?.getReader();
		if (reader) {
			try {
				for (;;) {
					const chunk = await reader.read();
					if (chunk.done) break;
					size += chunk.value.byteLength;
					if (size > file.size) {
						await reader.cancel();
						conflict();
					}
					digest.update(chunk.value);
				}
			} finally {
				reader.releaseLock();
			}
		}
		if (size !== file.size || `sha256:${digest.digest("hex")}` !== file.sha256)
			conflict();
	}
}
