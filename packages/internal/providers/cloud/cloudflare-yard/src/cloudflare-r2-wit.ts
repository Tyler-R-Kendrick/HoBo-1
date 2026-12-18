/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-runtime-typeof */
import type { AsyncBucketWitHost } from "@hobo/runtime-core/bindle-bucket-host";
import type { CloudflareR2Store } from "./cloudflare-r2-client.js";
import {
	CLOUDFLARE_R2_MAX_OBJECT_BYTES,
	CloudflareR2Error,
} from "./cloudflare-r2-protocol.js";
import { unsharedBytes } from "./cloudflare-wit-bytes.js";

type WitObject = Parameters<AsyncBucketWitHost["write"]>[0];
type Denial = "invalid-argument" | "forbidden" | "unavailable";
function field(value: unknown, key: string): unknown {
	try {
		if (typeof value !== "object" || value === null || Array.isArray(value))
			return undefined;
		const item = Object.getOwnPropertyDescriptor(value, key);
		return item && Object.hasOwn(item, "value") && item.enumerable
			? item.value
			: undefined;
	} catch {
		return undefined;
	}
}
function denial(
	error: unknown,
	operation: "read" | "write" | "delete",
): Denial | undefined {
	try {
		if (!(error instanceof CloudflareR2Error)) return undefined;
		if (error.code === "R2_OPERATION_DENIED") return "forbidden";
		if (
			error.code === "R2_KEY_INVALID" ||
			error.code === "R2_CONTENT_TYPE_INVALID" ||
			error.code === "R2_OBJECT_INVALID" ||
			error.code === "R2_REQUEST_INVALID" ||
			(operation === "write" && error.code === "R2_INTEGRITY_UNVERIFIED")
		)
			return "invalid-argument";
	} catch {}
	return undefined;
}
export function createCloudflareR2WitHost(
	store: CloudflareR2Store,
): AsyncBucketWitHost {
	return Object.freeze({
		async read(name: string) {
			try {
				const value = await store.read(name);
				return {
					tag: "ok" as const,
					val:
						value === undefined
							? undefined
							: {
									name: value.name,
									contentType: value.contentType,
									digest: value.digest,
									size: BigInt(value.size),
									body: value.body,
								},
				};
			} catch (error) {
				return {
					tag: "denied" as const,
					val: denial(error, "read") ?? "unavailable",
				};
			}
		},
		async write(value: WitObject) {
			const name = field(value, "name");
			const contentType = field(value, "contentType");
			const digest = field(value, "digest");
			const size = field(value, "size");
			const body = field(value, "body");
			if (
				typeof name !== "string" ||
				typeof contentType !== "string" ||
				typeof digest !== "string" ||
				typeof size !== "bigint" ||
				size < 0n ||
				size > BigInt(CLOUDFLARE_R2_MAX_OBJECT_BYTES) ||
				!unsharedBytes(body)
			)
				return { tag: "denied" as const, val: "invalid-argument" as const };
			try {
				await store.write({
					name,
					contentType,
					digest,
					size: Number(size),
					body,
				});
				return { tag: "ok" as const };
			} catch (error) {
				const reason = denial(error, "write");
				return reason
					? { tag: "denied" as const, val: reason }
					: { tag: "unknown" as const, val: undefined };
			}
		},
		async delete(name: string) {
			try {
				await store.delete(name);
				return { tag: "ok" as const };
			} catch (error) {
				const reason = denial(error, "delete");
				return reason
					? { tag: "denied" as const, val: reason }
					: { tag: "unknown" as const, val: undefined };
			}
		},
	});
}
/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-runtime-typeof */
