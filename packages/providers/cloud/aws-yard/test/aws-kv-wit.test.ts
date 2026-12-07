import { expect, it, vi } from "vitest";
import { AwsKvError, type AwsKvStore } from "../src/aws-kv.js";
import { createAwsKvWitHost } from "../src/aws-kv-wit.js";

it("preserves denied reads, pre-dispatch capacity and uncertain writes", async () => {
	const store: AwsKvStore = {
		get: vi.fn(async () => {
			throw new AwsKvError("AWS_KV_DENIED", "denied");
		}),
		exists: async () => false,
		set: vi.fn(async () => {
			throw new AwsKvError("AWS_KV_MUTATION_OUTCOME_UNKNOWN", "lost");
		}),
		delete: vi.fn(async () => {
			throw new AwsKvError("AWS_KV_CAPACITY", "busy");
		}),
	};
	const host = createAwsKvWitHost(store);
	expect(await host.get("one")).toEqual({ tag: "denied", val: "forbidden" });
	expect(await host.set("one", new Uint8Array([1]))).toEqual({
		tag: "unknown",
		val: undefined,
	});
	expect(await host.delete("one")).toEqual({
		tag: "denied",
		val: "capacity-exhausted",
	});
});

it("reports unclassifiable errors without throwing from the component interface", async () => {
	const thrown = new Proxy(
		{},
		{
			getPrototypeOf() {
				throw new Error("unavailable");
			},
		},
	);
	const fail = async () => {
		throw thrown;
	};
	const host = createAwsKvWitHost({
		get: fail,
		exists: fail,
		set: fail,
		delete: fail,
	});
	expect(await host.get("key")).toEqual({ tag: "denied", val: "unavailable" });
	expect(await host.set("key", new Uint8Array([1]))).toEqual({
		tag: "unknown",
		val: undefined,
	});
	expect(await host.delete("key")).toEqual({ tag: "unknown", val: undefined });
});
