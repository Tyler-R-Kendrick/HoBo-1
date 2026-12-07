import { expect, it, vi } from "vitest";
import { CloudflareKvError } from "../src/cloudflare-kv-protocol.js";
import { createCloudflareKvWitHost } from "../src/cloudflare-kv-wit.js";
import type { CloudflareKvStore } from "../src/cloudflare-runtime.js";

it("distinguishes forbidden operations, unavailable reads, and uncertain mutations", async () => {
	const store: CloudflareKvStore = {
		get: vi.fn(async () => {
			throw new CloudflareKvError("KV_READ_UNAVAILABLE", "lost");
		}),
		exists: async () => false,
		set: vi.fn(async () => {
			throw new CloudflareKvError("KV_MUTATION_OUTCOME_UNKNOWN", "lost");
		}),
		delete: vi.fn(async () => {
			throw new CloudflareKvError("KV_OPERATION_DENIED", "denied");
		}),
	};
	const host = createCloudflareKvWitHost(store);
	expect(await host.get("key")).toEqual({ tag: "denied", val: "unavailable" });
	expect(await host.set("key", new Uint8Array([1]))).toEqual({
		tag: "unknown",
		val: undefined,
	});
	expect(await host.delete("key")).toEqual({ tag: "denied", val: "forbidden" });
	expect(
		await host.set("key", new Uint8Array(new SharedArrayBuffer(1))),
	).toEqual({ tag: "denied", val: "invalid-argument" });
	expect(store.set).toHaveBeenCalledTimes(1);
});

it("reports a mutation that was never dispatched as unavailable", async () => {
	const unavailable = async () => {
		throw new CloudflareKvError("KV_MUTATION_UNAVAILABLE", "not dispatched");
	};
	const host = createCloudflareKvWitHost({
		get: async () => undefined,
		exists: async () => false,
		set: unavailable,
		delete: unavailable,
	});
	expect(await host.set("key", new Uint8Array([1]))).toEqual({
		tag: "denied",
		val: "unavailable",
	});
	expect(await host.delete("key")).toEqual({
		tag: "denied",
		val: "unavailable",
	});
});
