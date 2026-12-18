import { expect, it, vi } from "vitest";
import type { CloudflareR2Store } from "../src/cloudflare-r2-client.js";
import { CloudflareR2Error } from "../src/cloudflare-r2-protocol.js";
import { createCloudflareR2WitHost } from "../src/cloudflare-r2-wit.js";

it("distinguishes denied operations, invalid input and uncertain mutations", async () => {
	const store: CloudflareR2Store = {
		read: vi.fn(async () => {
			throw new CloudflareR2Error(
				"R2_METADATA_UNSUPPORTED",
				"foreign metadata",
			);
		}),
		write: vi.fn(async () => {
			throw new CloudflareR2Error("R2_MUTATION_OUTCOME_UNKNOWN", "lost");
		}),
		delete: vi.fn(async () => {
			throw new CloudflareR2Error("R2_OPERATION_DENIED", "denied");
		}),
	};
	const host = createCloudflareR2WitHost(store);
	const object = {
		name: "file",
		contentType: "text/plain",
		digest: `sha256:${"a".repeat(64)}`,
		size: 1n,
		body: new Uint8Array([1]),
	};
	expect(await host.read("file")).toEqual({
		tag: "denied",
		val: "unavailable",
	});
	expect(await host.write(object)).toEqual({ tag: "unknown", val: undefined });
	expect(await host.delete("file")).toEqual({
		tag: "denied",
		val: "forbidden",
	});
	expect(await host.write({ ...object, size: 1_048_577n })).toEqual({
		tag: "denied",
		val: "invalid-argument",
	});
	expect(
		await host.write({
			...object,
			body: new Uint8Array(new SharedArrayBuffer(1)),
		}),
	).toEqual({ tag: "denied", val: "invalid-argument" });
	expect(store.write).toHaveBeenCalledTimes(1);
});

it("rejects an object accessor without executing it", async () => {
	const store: CloudflareR2Store = {
		read: async () => undefined,
		write: vi.fn(async () => {}),
		delete: async () => {},
	};
	let invoked = false;
	const value = {
		name: "file",
		contentType: "text/plain",
		digest: `sha256:${"a".repeat(64)}`,
		size: 0n,
		body: new Uint8Array(),
	};
	Object.defineProperty(value, "name", {
		enumerable: true,
		get() {
			invoked = true;
			return "file";
		},
	});
	expect(await createCloudflareR2WitHost(store).write(value)).toEqual({
		tag: "denied",
		val: "invalid-argument",
	});
	expect(invoked).toBe(false);
	expect(store.write).not.toHaveBeenCalled();
});
