import { expect, it, vi } from "vitest";
import { AwsS3Error, type AwsS3Store } from "../src/aws-s3.js";
import { createAwsS3WitHost } from "../src/aws-s3-wit.js";

it("maps pre-dispatch denials and uncertain mutations to distinct WIT outcomes", async () => {
	const store: AwsS3Store = {
		read: vi.fn(async () => {
			throw new AwsS3Error("AWS_S3_DENIED", "denied");
		}),
		write: vi.fn(async () => {
			throw new AwsS3Error("AWS_S3_MUTATION_OUTCOME_UNKNOWN", "lost");
		}),
		delete: vi.fn(async () => {
			throw new AwsS3Error("AWS_S3_CAPACITY", "busy");
		}),
	};
	const host = createAwsS3WitHost(store);
	const object = {
		name: "file",
		contentType: "text/plain",
		digest: `sha256:${"a".repeat(64)}`,
		size: 1n,
		body: new Uint8Array([1]),
	};
	expect(await host.read("file")).toEqual({ tag: "denied", val: "forbidden" });
	expect(await host.write(object)).toEqual({ tag: "unknown", val: undefined });
	expect(await host.delete("file")).toEqual({
		tag: "denied",
		val: "capacity-exhausted",
	});
	expect(await host.write({ ...object, size: 1_048_577n })).toEqual({
		tag: "denied",
		val: "invalid-argument",
	});
	expect(store.write).toHaveBeenCalledTimes(1);
});

it("rejects an object accessor without invoking it", async () => {
	const store: AwsS3Store = {
		read: async () => undefined,
		write: vi.fn(async () => {}),
		delete: async () => {},
	};
	const host = createAwsS3WitHost(store);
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
	expect(await host.write(value)).toEqual({
		tag: "denied",
		val: "invalid-argument",
	});
	expect(invoked).toBe(false);
	expect(store.write).not.toHaveBeenCalled();
});

it("reports unclassifiable failures without throwing from the component interface", async () => {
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
	const host = createAwsS3WitHost({ read: fail, write: fail, delete: fail });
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
	expect(await host.delete("file")).toEqual({ tag: "unknown", val: undefined });
});
