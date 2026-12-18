/* oxlint-disable anti-slop/no-unknown-parameters */
import { types } from "node:util";
import type { AsyncKvWitHost } from "@hobo/runtime-core/bindle-kv-host";
import { AwsKvError, type AwsKvStore } from "./aws-kv.js";

type Denial =
	| "invalid-argument"
	| "forbidden"
	| "capacity-exhausted"
	| "unavailable";
function denial(error: unknown): Denial | undefined {
	try {
		if (!(error instanceof AwsKvError)) return undefined;
		if (error.code === "AWS_KV_DENIED") return "forbidden";
		if (error.code === "AWS_KV_CAPACITY") return "capacity-exhausted";
		if (
			error.code === "AWS_KV_KEY_INVALID" ||
			error.code === "AWS_KV_VALUE_INVALID"
		)
			return "invalid-argument";
	} catch {}
	return undefined;
}
export function createAwsKvWitHost(store: AwsKvStore): AsyncKvWitHost {
	return Object.freeze({
		async get(key: string) {
			try {
				return { tag: "ok" as const, val: await store.get(key) };
			} catch (error) {
				return { tag: "denied" as const, val: denial(error) ?? "unavailable" };
			}
		},
		async set(key: string, value: Uint8Array) {
			if (!types.isUint8Array(value) || types.isProxy(value))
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
