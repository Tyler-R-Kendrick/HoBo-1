import type { DurableObjectStorage } from "@alchemy.run/rivet";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vitest";
import { createRivetDurableObjectKvPort } from "../src/rivet-durable-object-kv.js";

function storage() {
	const data = new Map<string, unknown>();
	const value: Pick<DurableObjectStorage, "get" | "put" | "delete"> = {
		get: <T>(key: string) => Effect.sync(() => data.get(key) as T | undefined),
		put: <T>(key: string, item: T) =>
			Effect.sync(() => {
				data.set(key, item);
			}),
		delete: (key: string) => Effect.sync(() => data.delete(key)),
	};
	return { value, data };
}
const options = { namespace: "chat", maxInFlight: 1, timeoutMs: 1000 };

it("isolates namespaces and snapshots bytes on writes and reads", async () => {
	const backend = storage();
	const first = createRivetDurableObjectKvPort(backend.value, options);
	const second = createRivetDurableObjectKvPort(backend.value, {
		...options,
		namespace: "chat:other",
	});
	const bytes = Uint8Array.of(7);
	const saved = first.set("key", bytes);
	bytes[0] = 8;
	expect(await saved).toEqual({ status: "ok", value: undefined });
	expect(await second.get("key")).toEqual({ status: "ok", value: undefined });
	const read = await first.get("key");
	expect(read).toEqual({ status: "ok", value: Uint8Array.of(7) });
	if (read.status !== "ok" || !read.value)
		throw new Error("missing stored value");
	read.value[0] = 9;
	expect(await first.get("key")).toEqual({
		status: "ok",
		value: Uint8Array.of(7),
	});
	expect(await first.delete("key")).toEqual({ status: "ok", value: undefined });
	expect(await first.get("key")).toEqual({ status: "ok", value: undefined });
});

it("reports uncertain writes and refuses malformed stored bytes", async () => {
	const backend = storage();
	const failed = createRivetDurableObjectKvPort(
		{
			...backend.value,
			put: (key, item) =>
				backend.value
					.put(key, item)
					.pipe(Effect.andThen(Effect.die("after-write"))),
		},
		options,
	);
	expect(await failed.set("key", Uint8Array.of(7))).toEqual({
		status: "unknown",
	});
	expect(await failed.get("key")).toEqual({
		status: "ok",
		value: Uint8Array.of(7),
	});
	backend.data.set("hobo:kv:4:chat:bad", "invalid");
	expect(await failed.get("bad")).toEqual({
		status: "denied",
		code: "unavailable",
	});
	expect(await failed.set("x".repeat(4097), Uint8Array.of(1))).toEqual({
		status: "denied",
		code: "invalid-argument",
	});
});

it("keeps an unresolved native mutation in its capacity budget", async () => {
	const backend = storage();
	let finish!: () => void;
	const pending = new Promise<void>((resolve) => {
		finish = resolve;
	});
	const port = createRivetDurableObjectKvPort(
		{ ...backend.value, put: () => Effect.promise(() => pending) },
		{ ...options, timeoutMs: 20 },
	);
	expect(await port.set("key", Uint8Array.of(1))).toEqual({
		status: "unknown",
	});
	expect(await port.get("key")).toEqual({
		status: "denied",
		code: "capacity-exhausted",
	});
	finish();
	await vi.waitFor(
		async () =>
			expect(await port.get("key")).toEqual({ status: "ok", value: undefined }),
		{ timeout: 1000, interval: 10 },
	);
});

it("rejects invalid limits and accessors before using native storage", () => {
	const backend = storage();
	for (const input of [
		{ ...options, namespace: "" },
		{ ...options, namespace: "x".repeat(129) },
		{ ...options, maxInFlight: 0 },
		{ ...options, timeoutMs: 0 },
	])
		expect(() =>
			createRivetDurableObjectKvPort(backend.value, input),
		).toThrow();
	let invoked = false;
	const input = Object.defineProperty({ ...options }, "namespace", {
		get() {
			invoked = true;
			return "chat";
		},
	});
	expect(() => createRivetDurableObjectKvPort(backend.value, input)).toThrow();
	const native = Object.defineProperty({ ...backend.value }, "put", {
		get() {
			invoked = true;
			return backend.value.put;
		},
	});
	expect(() => createRivetDurableObjectKvPort(native, options)).toThrow();
	expect(invoked).toBe(false);
});
