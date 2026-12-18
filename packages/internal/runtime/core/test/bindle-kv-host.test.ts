import { describe, expect, it, vi } from "vitest";
import {
	type AsyncKvPort,
	BINDLE_KV_WIT_INTERFACE,
	type BindleKvAsyncImports,
	createBindleKvScope,
	createBindleKvScopeFromWit,
	instantiateBindleKvAsync,
	type KvOutcome,
} from "../src/bindle-kv-host.js";

const graph = {
	bindleName: "shop",
	applicationName: "web",
	resources: {
		web: { name: "web", kind: "web", declaredAllow: [], dependsOn: ["kv"] },
		sessions: {
			name: "sessions",
			kind: "kv",
			declaredAllow: ["get", "set"],
			dependsOn: [],
		},
	},
	edges: [{ from: "web", to: "sessions" }],
};
type MutableKvPort = {
	get: AsyncKvPort["get"];
	set: AsyncKvPort["set"];
	delete: AsyncKvPort["delete"];
};
function fixture() {
	const data = new Map<string, Uint8Array>();
	const port: MutableKvPort = {
		get: vi.fn<AsyncKvPort["get"]>(async (key) => ({
			status: "ok",
			value: data.get(key),
		})),
		set: vi.fn<AsyncKvPort["set"]>(async (key, value) => {
			data.set(key, value);
			return { status: "ok", value: undefined };
		}),
		delete: vi.fn<AsyncKvPort["delete"]>(async (key) => {
			data.delete(key);
			return { status: "ok", value: undefined };
		}),
	};
	return { data, port };
}
const options = { maxInFlight: 1, timeoutMs: 50, verify: () => true };

it("scopes an existing asynchronous WIT host without hiding unknown mutations", async () => {
	const host = {
		get: vi.fn(async () => ({ tag: "ok" as const, val: new Uint8Array([7]) })),
		set: vi.fn(async () => ({
			tag: "unknown" as const,
			val: { requestId: "request-1", fingerprint: "fingerprint-1" },
		})),
		delete: vi.fn(async () => ({ tag: "ok" as const })),
	};
	const scope = createBindleKvScopeFromWit(graph, "sessions", host, options);
	expect(await scope.wit.get("key")).toEqual({
		tag: "ok",
		val: new Uint8Array([7]),
	});
	expect(await scope.wit.set("key", new Uint8Array([1]))).toEqual({
		tag: "unknown",
		val: { requestId: "request-1", fingerprint: "fingerprint-1" },
	});
	expect(await scope.wit.delete("key")).toEqual({
		tag: "denied",
		val: "forbidden",
	});
	expect(host.delete).not.toHaveBeenCalled();
	vi.stubGlobal("WebAssembly", { Suspending: () => {}, promising: () => {} });
	try {
		const component = {
			digest: `sha256:${"a".repeat(64)}`,
			imports: [BINDLE_KV_WIT_INTERFACE],
			instantiate: () => "started",
		};
		await expect(
			instantiateBindleKvAsync(host, { component, verify: () => true }),
		).rejects.toThrow("bindle_kv.invalid_component");
		expect(
			await instantiateBindleKvAsync(scope.wit, {
				component,
				verify: () => true,
			}),
		).toEqual({ status: "started", value: "started" });
	} finally {
		vi.unstubAllGlobals();
	}
	scope.revoke();
	expect(await scope.wit.get("key")).toEqual({
		tag: "denied",
		val: "forbidden",
	});
	expect(host.get).toHaveBeenCalledTimes(1);
});

it("quarantines an unobservable WIT mutation without invoking it twice", async () => {
	const set = vi.fn((): Promise<never> => {
		throw new Error("dispatch outcome is unknown");
	});
	const scope = createBindleKvScopeFromWit(
		graph,
		"sessions",
		{
			get: async () => ({ tag: "ok", val: undefined }),
			set,
			delete: async () => ({ tag: "ok" }),
		},
		options,
	);
	expect(await scope.wit.set("key", new Uint8Array([1]))).toEqual({
		tag: "unknown",
		val: undefined,
	});
	expect(await scope.wit.set("key", new Uint8Array([1]))).toEqual({
		tag: "denied",
		val: "capacity-exhausted",
	});
	expect(set).toHaveBeenCalledTimes(1);
});

it("preserves WIT denials and treats malformed results as uncertain", async () => {
	const denied = createBindleKvScopeFromWit(
		graph,
		"sessions",
		{
			get: async () => ({ tag: "denied", val: "forbidden" }),
			set: async () => ({ tag: "denied", val: "invalid-argument" }),
			delete: async () => ({ tag: "ok" }),
		},
		options,
	);
	expect(await denied.wit.get("key")).toEqual({
		tag: "denied",
		val: "forbidden",
	});
	expect(await denied.wit.set("key", new Uint8Array([1]))).toEqual({
		tag: "denied",
		val: "invalid-argument",
	});
	const getter = vi.fn(() => "ok");
	const malformed = Object.create(null);
	Object.defineProperty(malformed, "tag", { enumerable: true, get: getter });
	const invalid = createBindleKvScopeFromWit(
		graph,
		"sessions",
		{
			get: async () => malformed,
			set: async () => malformed,
			delete: async () => ({ tag: "ok" }),
		},
		options,
	);
	expect(await invalid.wit.get("key")).toEqual({
		tag: "denied",
		val: "unavailable",
	});
	expect(await invalid.wit.set("key", new Uint8Array([1]))).toEqual({
		tag: "unknown",
		val: undefined,
	});
	expect(getter).not.toHaveBeenCalled();
});

describe("provider-neutral asynchronous Bindle key-value scope", () => {
	it("verifies exact async imports and component identity before startup", async () => {
		const scope = createBindleKvScope(
			graph,
			"sessions",
			fixture().port,
			options,
		);
		const factory = vi.fn((_imports: BindleKvAsyncImports) => "ready");
		const component = {
			digest: `sha256:${"a".repeat(64)}`,
			imports: [BINDLE_KV_WIT_INTERFACE],
			instantiate: factory,
		};
		vi.stubGlobal("WebAssembly", {});
		try {
			await expect(
				instantiateBindleKvAsync(scope.wit, { component, verify: () => true }),
			).rejects.toThrow("bindle_kv.async_unavailable");
			vi.stubGlobal("WebAssembly", {
				Suspending: () => {},
				promising: () => {},
			});
			for (const imports of [
				[],
				["hobo:keyvalue/store"],
				["hobo:keyvalue/store@0.2.0"],
				[BINDLE_KV_WIT_INTERFACE, "hobo:keyvalue/store@0.2.0"],
			]) {
				await expect(
					instantiateBindleKvAsync(scope.wit, {
						component: { ...component, imports },
						verify: () => true,
					}),
				).rejects.toThrow("bindle_kv.async_interface_unverified");
			}
			await expect(
				instantiateBindleKvAsync(scope.wit, { component, verify: () => false }),
			).rejects.toThrow("bindle_kv.async_component_unverified");
			await expect(
				instantiateBindleKvAsync(
					{ ...scope.wit },
					{ component, verify: () => true },
				),
			).rejects.toThrow("bindle_kv.invalid_component");
			const hostileImports = [BINDLE_KV_WIT_INTERFACE];
			Object.defineProperty(hostileImports, "0", {
				enumerable: true,
				get() {
					throw new Error("getter invoked");
				},
			});
			await expect(
				instantiateBindleKvAsync(scope.wit, {
					component: { ...component, imports: hostileImports },
					verify: () => true,
				}),
			).rejects.toThrow("bindle_kv.invalid_component");
			expect(factory).not.toHaveBeenCalled();
			expect(
				await instantiateBindleKvAsync(scope.wit, {
					component,
					verify: (candidate, host) =>
						candidate.instantiate === factory && host === scope.wit,
				}),
			).toEqual({ status: "started", value: "ready" });
			expect(factory.mock.calls[0]?.[0]).toEqual({
				[BINDLE_KV_WIT_INTERFACE]: scope.wit,
				"hobo:keyvalue/store": scope.wit,
			});
		} finally {
			vi.unstubAllGlobals();
		}
	});
	it("fences a timed-out startup and in-flight mutations without retrying", async () => {
		vi.stubGlobal("WebAssembly", { Suspending: () => {}, promising: () => {} });
		let settle: (value: { status: "ok"; value: undefined }) => void = () => {};
		const port = fixture().port;
		port.set = vi.fn<AsyncKvPort["set"]>(
			() =>
				new Promise<KvOutcome<undefined>>((resolve) => {
					settle = resolve;
				}),
		);
		const scope = createBindleKvScope(graph, "sessions", port, {
			...options,
			timeoutMs: 1_000,
		});
		let dispatched: Promise<unknown> | undefined;
		const component = {
			digest: `sha256:${"a".repeat(64)}`,
			imports: [BINDLE_KV_WIT_INTERFACE],
			instantiate: async () => {
				dispatched = scope.wit.set("key", new Uint8Array([1]));
				await new Promise(() => {});
				return "ready";
			},
		};
		try {
			const pending = instantiateBindleKvAsync(scope.wit, {
				component,
				verify: () => true,
				timeoutMs: 20,
			});
			await new Promise((resolve) => setTimeout(resolve, 1));
			expect(
				await instantiateBindleKvAsync(scope.wit, {
					component,
					verify: () => true,
				}),
			).toEqual({ status: "busy" });
			expect(await pending).toEqual({ status: "unknown" });
			settle({ status: "ok", value: undefined });
			expect(await dispatched).toEqual({ tag: "unknown", val: undefined });
			expect(await scope.wit.get("key")).toEqual({
				tag: "denied",
				val: "forbidden",
			});
			expect(
				await instantiateBindleKvAsync(scope.wit, {
					component,
					verify: () => true,
				}),
			).toEqual({ status: "unknown" });
			expect(port.set).toHaveBeenCalledTimes(1);
		} finally {
			vi.unstubAllGlobals();
		}
	});
	it("does not publish a started instance while a startup operation remains in flight", async () => {
		vi.stubGlobal("WebAssembly", { Suspending: () => {}, promising: () => {} });
		let settle: (value: { status: "ok"; value: undefined }) => void = () => {};
		const port = fixture().port;
		port.set = vi.fn<AsyncKvPort["set"]>(
			() =>
				new Promise<KvOutcome<undefined>>((resolve) => {
					settle = resolve;
				}),
		);
		const scope = createBindleKvScope(graph, "sessions", port, {
			...options,
			timeoutMs: 1_000,
		});
		let dispatched: Promise<unknown> | undefined;
		try {
			const result = await instantiateBindleKvAsync(scope.wit, {
				component: {
					digest: `sha256:${"a".repeat(64)}`,
					imports: [BINDLE_KV_WIT_INTERFACE],
					instantiate: () => {
						dispatched = scope.wit.set("key", new Uint8Array([1]));
						return "ready";
					},
				},
				verify: () => true,
			});
			expect(result).toEqual({ status: "unknown" });
			settle({ status: "ok", value: undefined });
			expect(await dispatched).toEqual({ tag: "unknown", val: undefined });
			expect(await scope.wit.get("key")).toEqual({
				tag: "denied",
				val: "forbidden",
			});
		} finally {
			vi.unstubAllGlobals();
		}
	});
	it("enforces the named grant and isolates supplied and returned bytes", async () => {
		const f = fixture();
		const scope = createBindleKvScope(graph, "sessions", f.port, options);
		const input = new Uint8Array([1, 2]);
		expect(await scope.store.set("one", input)).toEqual({
			status: "ok",
			value: undefined,
		});
		input[0] = 9;
		const result = await scope.store.get("one");
		expect(result).toEqual({ status: "ok", value: new Uint8Array([1, 2]) });
		if (result.status !== "ok" || !result.value)
			throw new Error("missing value");
		result.value[0] = 8;
		expect(f.data.get("one")).toEqual(new Uint8Array([1, 2]));
		expect(await scope.store.delete("one")).toEqual({
			status: "denied",
			code: "forbidden",
		});
		expect(f.port.delete).not.toHaveBeenCalled();
		expect(await scope.wit.get("one")).toEqual({
			tag: "ok",
			val: new Uint8Array([1, 2]),
		});
		expect(await scope.wit.delete("one")).toEqual({
			tag: "denied",
			val: "forbidden",
		});
	});
	it("keeps capacity occupied after a timed-out dispatch until it settles", async () => {
		const f = fixture();
		let finish: (result: { status: "ok"; value: undefined }) => void = () => {};
		f.port.set = vi.fn(
			() =>
				new Promise<{ status: "ok"; value: undefined }>((resolve) => {
					finish = resolve;
				}),
		);
		const scope = createBindleKvScope(graph, "sessions", f.port, {
			...options,
			timeoutMs: 10,
		});
		expect(await scope.store.set("one", new Uint8Array([1]))).toEqual({
			status: "unknown",
		});
		expect(await scope.wit.set("one", new Uint8Array([1]))).toEqual({
			tag: "denied",
			val: "capacity-exhausted",
		});
		expect(await scope.store.get("one")).toEqual({
			status: "denied",
			code: "capacity-exhausted",
		});
		finish({ status: "ok", value: undefined });
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect((await scope.store.get("one")).status).toBe("ok");
	});
	it("returns unknown for a write when authority is revoked after dispatch", async () => {
		const f = fixture();
		let finish: (result: { status: "ok"; value: undefined }) => void = () => {};
		f.port.set = vi.fn(
			() =>
				new Promise<{ status: "ok"; value: undefined }>((resolve) => {
					finish = resolve;
				}),
		);
		const scope = createBindleKvScope(graph, "sessions", f.port, options);
		const pending = scope.store.set("one", new Uint8Array([1]));
		scope.revoke();
		finish({ status: "ok", value: undefined });
		expect(await pending).toEqual({ status: "unknown" });
		expect(await scope.store.get("one")).toEqual({
			status: "denied",
			code: "forbidden",
		});
	});
	it("bounds reentrant verification and denies malformed provider replies", async () => {
		const f = fixture();
		let nested: Promise<unknown> | undefined;
		let scope: ReturnType<typeof createBindleKvScope>;
		scope = createBindleKvScope(graph, "sessions", f.port, {
			...options,
			verify: () => {
				nested = scope.store.get("nested");
				return true;
			},
		});
		expect((await scope.store.get("one")).status).toBe("ok");
		expect(await nested).toEqual({
			status: "denied",
			code: "capacity-exhausted",
		});
		f.port.get = vi.fn(async () => ({ status: "ok" }) as never);
		const malformed = createBindleKvScope(graph, "sessions", f.port, options);
		expect(await malformed.store.get("one")).toEqual({
			status: "denied",
			code: "unavailable",
		});
	});
	it("preserves a bounded provider reconciliation identity", async () => {
		const f = fixture();
		f.port.set = vi.fn<AsyncKvPort["set"]>(async () => ({
			status: "unknown",
			operation: { requestId: "request-1", fingerprint: "digest-1" },
		}));
		const scope = createBindleKvScope(graph, "sessions", f.port, options);
		expect(await scope.store.set("one", new Uint8Array([1]))).toEqual({
			status: "unknown",
			operation: { requestId: "request-1", fingerprint: "digest-1" },
		});
		expect(await scope.wit.set("one", new Uint8Array([1]))).toEqual({
			tag: "unknown",
			val: { requestId: "request-1", fingerprint: "digest-1" },
		});
	});
	it("quarantines capacity when a provider throws after it is called", async () => {
		const f = fixture();
		f.port.set = vi.fn(() => {
			throw new Error("lost dispatch");
		});
		const scope = createBindleKvScope(graph, "sessions", f.port, options);
		expect(await scope.store.set("one", new Uint8Array([1]))).toEqual({
			status: "unknown",
		});
		expect(await scope.store.get("one")).toEqual({
			status: "denied",
			code: "capacity-exhausted",
		});
	});
	it("does not execute a provider promise constructor accessor", async () => {
		const f = fixture();
		let called = false;
		const pending = Promise.resolve({
			status: "ok" as const,
			value: undefined,
		});
		Object.defineProperty(pending, "constructor", {
			get() {
				called = true;
				throw new Error("unexpected accessor");
			},
		});
		f.port.set = () => pending;
		const scope = createBindleKvScope(graph, "sessions", f.port, options);
		expect(await scope.store.set("one", new Uint8Array([1]))).toEqual({
			status: "unknown",
		});
		expect(called).toBe(false);
		expect(await scope.store.get("one")).toEqual({
			status: "denied",
			code: "capacity-exhausted",
		});
	});
});
