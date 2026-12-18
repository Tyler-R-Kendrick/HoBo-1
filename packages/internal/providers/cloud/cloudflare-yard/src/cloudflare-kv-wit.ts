/* oxlint-disable anti-slop/no-unknown-parameters */
import type { AsyncKvWitHost } from "@hobo/runtime-core/bindle-kv-host";
import { CloudflareKvError } from "./cloudflare-kv-protocol.js";
import type { CloudflareKvStore } from "./cloudflare-runtime.js";
import { unsharedBytes } from "./cloudflare-wit-bytes.js";

type Denial = "invalid-argument" | "forbidden" | "unavailable";
function denial(error: unknown): Denial | undefined {
	try {
		if (!(error instanceof CloudflareKvError)) return undefined;
		if (error.code === "KV_OPERATION_DENIED") return "forbidden";
		if (error.code === "KV_MUTATION_UNAVAILABLE") return "unavailable";
		if (error.code === "KV_KEY_INVALID" || error.code === "KV_VALUE_INVALID")
			return "invalid-argument";
	} catch {}
	return undefined;
}

export function createCloudflareKvWitHost(
	store: CloudflareKvStore,
): AsyncKvWitHost {
	return Object.freeze({
		async get(key: string) {
			try {
				return { tag: "ok" as const, val: await store.get(key) };
			} catch (error) {
				return { tag: "denied" as const, val: denial(error) ?? "unavailable" };
			}
		},
		async set(key: string, value: Uint8Array) {
			if (!unsharedBytes(value))
				return { tag: "denied" as const, val: "invalid-argument" as const };
			try {
				await store.set({ key, value });
				return { tag: "ok" as const };
			} catch (error) {
				const reason = denial(error);
				return reason
					? { tag: "denied" as const, val: reason }
					: { tag: "unknown" as const, val: undefined };
			}
		},
		async delete(key: string) {
			try {
				await store.delete(key);
				return { tag: "ok" as const };
			} catch (error) {
				const reason = denial(error);
				return reason
					? { tag: "denied" as const, val: reason }
					: { tag: "unknown" as const, val: undefined };
			}
		},
	});
}
/* oxlint-enable anti-slop/no-unknown-parameters */
