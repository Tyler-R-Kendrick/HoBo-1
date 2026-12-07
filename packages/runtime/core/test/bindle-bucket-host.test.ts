import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
	BINDLE_BUCKET_WIT_INTERFACE,
	createBindleBucketScope,
	instantiateBindleBucketAsync,
} from "../src/bindle-bucket-host.js";
import type { AsyncKvPort } from "../src/bindle-kv-host.js";

const graph = {
	bindleName: "shop",
	applicationName: "web",
	resources: {
		web: {
			name: "web",
			kind: "web",
			declaredAllow: [],
			dependsOn: ["bucket", "bucket"],
		},
		images: {
			name: "images",
			kind: "bucket",
			declaredAllow: ["read", "write"],
			dependsOn: [],
		},
		archive: {
			name: "archive",
			kind: "bucket",
			declaredAllow: ["read", "write", "delete"],
			dependsOn: [],
		},
	},
	edges: [
		{ from: "web", to: "images" },
		{ from: "web", to: "archive" },
	],
};
function fixture() {
	const data = new Map<string, Uint8Array>();
	const port: AsyncKvPort = {
		get: vi.fn(async (key) => ({ status: "ok", value: data.get(key) })),
		set: vi.fn(async (key, value) => {
			data.set(key, value);
			return { status: "ok", value: undefined };
		}),
		delete: vi.fn(async (key) => {
			data.delete(key);
			return { status: "ok", value: undefined };
		}),
	};
	return { data, port };
}
const object = (name: string, body = new Uint8Array([1, 2, 3])) => ({
	name,
	contentType: "application/octet-stream",
	digest: `sha256:${createHash("sha256").update(body).digest("hex")}`,
	size: body.byteLength,
	body,
});
const options = { maxInFlight: 2, timeoutMs: 100, verify: () => true };
describe("scoped bucket objects backed by an asynchronous byte store", () => {
	it("verifies component identity and exact async blobstore import before starting", async () => {
		const scope = createBindleBucketScope(
			graph,
			"images",
			fixture().port,
			options,
		);
		const factory = vi.fn(() => "ready");
		const component = {
			digest: `sha256:${"a".repeat(64)}`,
			imports: [BINDLE_BUCKET_WIT_INTERFACE],
			instantiate: factory,
		};
		vi.stubGlobal("WebAssembly", { Suspending: () => {}, promising: () => {} });
		try {
			await expect(
				instantiateBindleBucketAsync(scope.wit, {
					component: { ...component, imports: ["hobo:blobstore/store@0.2.0"] },
					verify: () => true,
				}),
			).rejects.toThrow("bindle_bucket.async_interface_unverified");
			await expect(
				instantiateBindleBucketAsync(scope.wit, {
					component,
					verify: () => false,
				}),
			).rejects.toThrow("bindle_bucket.async_component_unverified");
			await expect(
				instantiateBindleBucketAsync(
					{ ...scope.wit },
					{ component, verify: () => true },
				),
			).rejects.toThrow("bindle_bucket.invalid_component");
			expect(factory).not.toHaveBeenCalled();
			expect(
				await instantiateBindleBucketAsync(scope.wit, {
					component,
					verify: (candidate, host) =>
						candidate.instantiate === factory && host === scope.wit,
				}),
			).toEqual({ status: "started", value: "ready" });
		} finally {
			vi.unstubAllGlobals();
		}
	});
	it("fences late bucket writes after an unresolved component start", async () => {
		vi.stubGlobal("WebAssembly", { Suspending: () => {}, promising: () => {} });
		let settle: (value: { status: "ok"; value: undefined }) => void = () => {};
		const port: AsyncKvPort = {
			...fixture().port,
			set: vi.fn(
				() =>
					new Promise((resolve) => {
						settle = resolve;
					}),
			),
		};
		const scope = createBindleBucketScope(graph, "images", port, {
			...options,
			timeoutMs: 1_000,
		});
		let dispatched: Promise<unknown> | undefined;
		const value = object("logo");
		const component = {
			digest: `sha256:${"a".repeat(64)}`,
			imports: [BINDLE_BUCKET_WIT_INTERFACE],
			instantiate: async () => {
				dispatched = scope.wit.write({ ...value, size: BigInt(value.size) });
				await new Promise(() => {});
				return "ready";
			},
		};
		try {
			const pending = instantiateBindleBucketAsync(scope.wit, {
				component,
				verify: () => true,
				timeoutMs: 20,
			});
			await new Promise((resolve) => setTimeout(resolve, 1));
			expect(
				await instantiateBindleBucketAsync(scope.wit, {
					component,
					verify: () => true,
				}),
			).toEqual({ status: "busy" });
			expect(await pending).toEqual({ status: "unknown" });
			settle({ status: "ok", value: undefined });
			expect(await dispatched).toEqual({ tag: "unknown", val: undefined });
			expect(await scope.wit.read("logo")).toEqual({
				tag: "denied",
				val: "forbidden",
			});
			expect(
				await instantiateBindleBucketAsync(scope.wit, {
					component,
					verify: () => true,
				}),
			).toEqual({ status: "unknown" });
			expect(port.set).toHaveBeenCalledTimes(1);
		} finally {
			vi.unstubAllGlobals();
		}
	});
	it("isolates named buckets and validates content and metadata", async () => {
		const f = fixture();
		const images = createBindleBucketScope(graph, "images", f.port, options);
		const archive = createBindleBucketScope(graph, "archive", f.port, options);
		const first = object("logo");
		expect(await images.store.write(first)).toEqual({
			status: "ok",
			value: undefined,
		});
		first.body[0] = 9;
		expect(await images.store.read("logo")).toEqual({
			status: "ok",
			value: object("logo"),
		});
		expect(await images.wit.read("logo")).toEqual({
			tag: "ok",
			val: { ...object("logo"), size: 3n },
		});
		expect(await images.wit.read("missing")).toEqual({
			tag: "ok",
			val: undefined,
		});
		expect(await archive.store.read("logo")).toEqual({
			status: "ok",
			value: undefined,
		});
		expect(await images.store.delete("logo")).toEqual({
			status: "denied",
			code: "forbidden",
		});
		expect(f.port.delete).not.toHaveBeenCalled();
		expect(
			await images.store.write({
				...object("bad"),
				digest: `sha256:${"a".repeat(64)}`,
			}),
		).toEqual({ status: "denied", code: "invalid-argument" });
		expect(f.port.set).toHaveBeenCalledTimes(1);
	});
	it("rejects corrupt objects and unavailable authority before disclosure", async () => {
		const f = fixture();
		let disclose = true;
		const scope = createBindleBucketScope(graph, "images", f.port, {
			...options,
			verify: ({ phase }) => phase !== "disclose" || disclose,
		});
		await scope.store.write(object("logo"));
		const key = [...f.data.keys()][0];
		if (!key) throw new Error("missing object key");
		f.data.set(
			key,
			new TextEncoder().encode('{"name":"logo","body":"not-base64"}'),
		);
		expect(await scope.store.read("logo")).toEqual({
			status: "denied",
			code: "unavailable",
		});
		disclose = false;
		expect(await scope.store.read("logo")).toEqual({
			status: "denied",
			code: "unavailable",
		});
		scope.revoke();
		expect(await scope.store.read("logo")).toEqual({
			status: "denied",
			code: "forbidden",
		});
	});
	it("preserves uncertain mutation outcomes and declared size bounds", async () => {
		const f = fixture();
		const port: AsyncKvPort = {
			...f.port,
			set: async () => ({
				status: "unknown",
				operation: { requestId: "r", fingerprint: "f" },
			}),
		};
		const scope = createBindleBucketScope(graph, "images", port, options);
		expect(await scope.store.write(object("one"))).toEqual({
			status: "unknown",
			operation: { requestId: "r", fingerprint: "f" },
		});
		const value = object("one");
		expect(
			await scope.wit.write({ ...value, size: BigInt(value.size) }),
		).toEqual({ tag: "unknown", val: { requestId: "r", fingerprint: "f" } });
		expect(await scope.wit.write({ ...value, size: 20_481n })).toEqual({
			tag: "denied",
			val: "invalid-argument",
		});
		expect(await scope.wit.delete("one")).toEqual({
			tag: "denied",
			val: "forbidden",
		});
		expect(
			await scope.store.write(object("large", new Uint8Array(20_481))),
		).toEqual({ status: "denied", code: "invalid-argument" });
	});
	it("attests the exact namespace and both phases of each operation", async () => {
		const f = fixture();
		const claims: Array<{
			operation: string;
			name: string;
			phase: string;
			namespace: string;
			storageKey: string;
			layout: string;
		}> = [];
		const scope = createBindleBucketScope(graph, "archive", f.port, {
			...options,
			verify: (claim) => {
				claims.push(claim);
				return claim.port === f.port && claim.grant.resourceName === "archive";
			},
		});
		await scope.store.write(object("logo"));
		await scope.store.read("logo");
		expect(claims.map(({ operation, phase }) => [operation, phase])).toEqual([
			["write", "dispatch"],
			["write", "disclose"],
			["read", "dispatch"],
			["read", "disclose"],
		]);
		expect(
			claims.every(
				(claim) =>
					claim.layout === "hobo-bucket-v1" &&
					claim.name === "logo" &&
					claim.storageKey.startsWith(claim.namespace),
			),
		).toBe(true);
	});
});

it.each([
	"throws",
	"fires synchronously",
] as const)("does not start a bucket component when its timer %s", async (mode) => {
	vi.resetModules();
	vi.stubGlobal("WebAssembly", { Suspending: () => {}, promising: () => {} });
	const timer = vi.spyOn(globalThis, "setTimeout");
	timer.mockImplementationOnce((callback) => {
		if (mode === "throws") throw new Error("timer unavailable");
		callback();
		return 0 as never;
	});
	try {
		const bucket = await import("../src/bindle-bucket-host.js");
		const scope = bucket.createBindleBucketScope(
			graph,
			"images",
			fixture().port,
			options,
		);
		const instantiate = vi.fn(() => "ready");
		const component = {
			digest: `sha256:${"a".repeat(64)}`,
			imports: [bucket.BINDLE_BUCKET_WIT_INTERFACE],
			instantiate,
		};
		expect(
			await bucket.instantiateBindleBucketAsync(scope.wit, {
				component,
				verify: () => true,
			}),
		).toEqual({ status: "unknown" });
		expect(instantiate).not.toHaveBeenCalled();
	} finally {
		timer.mockRestore();
		vi.unstubAllGlobals();
		vi.resetModules();
	}
});
