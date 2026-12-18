import {
	DURABLE_MESSAGING_LIMITS,
	DURABLE_MESSAGING_WIT_INTERFACE,
	DURABLE_QUEUE_MAX_LIMITS,
	DURABLE_QUEUE_WIT_INTERFACE,
	type DurableMessaging,
	type DurableQueue,
} from "@hobo/core";
import { expect, expectTypeOf, it, vi } from "vitest";
import {
	BINDLE_BUCKET_WIT_INTERFACE,
	createBindleBucketScope,
} from "../src/bindle-bucket-host.js";
import {
	type AsyncKvPort,
	type AsyncKvWitHost,
	BINDLE_KV_WIT_INTERFACE,
	createBindleKvScope,
	instantiateBindleKvAsync,
} from "../src/bindle-kv-host.js";
import { instantiateNamedBindleAsync } from "../src/bindle-named-component.js";
import {
	type BindleAsyncImports,
	type BindleStorageAsyncImports,
	instantiateBindleAsync,
	instantiateBindleMessagingStorageAsync,
	instantiateBindleStorageAsync,
	instantiateBindleStorageQueueAsync,
} from "../src/bindle-storage-component.js";
import {
	createDurableMessagingLifecycle,
	createDurableMessagingLimitsGrant,
	createDurableMessagingWitHost,
	type DurableMessagingWitHost,
	instantiateDurableMessagingAsync,
} from "../src/durable-messaging-host.js";
import { createDurableQueueWitHost } from "../src/durable-queue-host.js";

it("exposes only selected host interfaces to the component type", () => {
	type Selected = BindleAsyncImports<{
		kv: AsyncKvWitHost;
		topics: DurableMessagingWitHost;
	}>;
	expectTypeOf<keyof Selected>().toEqualTypeOf<
		| typeof BINDLE_KV_WIT_INTERFACE
		| "hobo:keyvalue/store"
		| typeof DURABLE_MESSAGING_WIT_INTERFACE
		| "hobo:durable-messaging/messaging"
	>();
});

const graph = {
	bindleName: "shop",
	applicationName: "web",
	resources: {
		web: {
			name: "web",
			kind: "web",
			declaredAllow: [],
			dependsOn: ["kv", "bucket"],
		},
		sessions: {
			name: "sessions",
			kind: "kv",
			declaredAllow: ["get", "set"],
			dependsOn: [],
		},
		assets: {
			name: "assets",
			kind: "bucket",
			declaredAllow: ["read", "write"],
			dependsOn: [],
		},
	},
	edges: [
		{ from: "web", to: "sessions" },
		{ from: "web", to: "assets" },
	],
};
function fixture(port?: AsyncKvPort) {
	const storage = new Map<string, Uint8Array>();
	const underlying: AsyncKvPort = port ?? {
		get: async (key) => ({ status: "ok", value: storage.get(key) }),
		set: async (key, value) => {
			storage.set(key, value);
			return { status: "ok", value: undefined };
		},
		delete: async (key) => {
			storage.delete(key);
			return { status: "ok", value: undefined };
		},
	};
	const options = { maxInFlight: 2, timeoutMs: 1000, verify: () => true };
	return {
		kv: createBindleKvScope(graph, "sessions", underlying, options),
		bucket: createBindleBucketScope(graph, "assets", underlying, options),
	};
}
const component = {
	digest: `sha256:${"a".repeat(64)}`,
	imports: [BINDLE_KV_WIT_INTERFACE, BINDLE_BUCKET_WIT_INTERFACE],
	instantiate: () => "ready",
};

it("recognizes distinct key-value and bucket host kinds in named bindings", async () => {
	vi.stubGlobal("WebAssembly", { Suspending: () => {}, promising: () => {} });
	try {
		const { kv, bucket } = fixture();
		const started = await instantiateNamedBindleAsync(
			{
				data: { kind: "kv", host: kv.wit },
				assets: { kind: "bucket", host: bucket.wit },
			},
			{
				component: {
					digest: component.digest,
					imports: ["data", "assets"],
					instantiate: () => "ready",
				},
				verify: (_candidate, hosts) =>
					hosts.data.host === kv.wit && hosts.assets.host === bucket.wit,
			},
		);
		expect(started).toEqual({ status: "started", value: "ready" });
	} finally {
		vi.unstubAllGlobals();
	}
});

it("requires both exact imports and verifies both registered scopes", async () => {
	vi.stubGlobal("WebAssembly", { Suspending: () => {}, promising: () => {} });
	try {
		const { kv, bucket } = fixture();
		for (const imports of [
			[BINDLE_KV_WIT_INTERFACE],
			[BINDLE_BUCKET_WIT_INTERFACE],
			[...component.imports, "hobo:blobstore/store@0.2.0"],
			[...component.imports, DURABLE_QUEUE_WIT_INTERFACE],
			[...component.imports, DURABLE_MESSAGING_WIT_INTERFACE],
		]) {
			await expect(
				instantiateBindleStorageAsync(kv.wit, bucket.wit, {
					component: { ...component, imports },
					verify: () => true,
				}),
			).rejects.toThrow("bindle_storage.async_interface_unverified");
		}
		await expect(
			instantiateBindleStorageAsync(
				kv.wit,
				{ ...bucket.wit },
				{ component, verify: () => true },
			),
		).rejects.toThrow("bindle_storage.invalid_component");
		await expect(
			instantiateBindleStorageAsync(kv.wit, bucket.wit, {
				component,
				verify: () => false,
			}),
		).rejects.toThrow("bindle_storage.async_component_unverified");
		const factory = vi.fn((_imports: BindleStorageAsyncImports) => "ready");
		expect(
			await instantiateBindleStorageAsync(kv.wit, bucket.wit, {
				component: { ...component, instantiate: factory },
				verify: (candidate, hosts) =>
					candidate.instantiate === factory &&
					hosts.kv === kv.wit &&
					hosts.bucket === bucket.wit,
			}),
		).toEqual({ status: "started", value: "ready" });
		expect(factory.mock.calls[0]?.[0]).toMatchObject({
			[BINDLE_KV_WIT_INTERFACE]: kv.wit,
			[BINDLE_BUCKET_WIT_INTERFACE]: bucket.wit,
		});
	} finally {
		vi.unstubAllGlobals();
	}
});

it("starts every nonempty selection of async interfaces and rejects unbound imports", async () => {
	vi.stubGlobal("WebAssembly", { Suspending: () => {}, promising: () => {} });
	try {
		const { kv, bucket } = fixture();
		const unused = async () => {
			throw new Error("unused");
		};
		const queue = createDurableQueueWitHost(
			{
				limits: unused,
				enqueue: unused,
				dequeue: unused,
				complete: unused,
				release: unused,
				extendLease: unused,
			},
			{
				limits: DURABLE_QUEUE_MAX_LIMITS,
				maxInFlight: 1,
				timeoutMs: 1000,
				now: () => 1000,
				authorize: () => true,
			},
		);
		const topics = createDurableMessagingWitHost(
			{
				limits: DURABLE_MESSAGING_LIMITS,
				ensureTopic: unused,
				ensureSubscription: unused,
				publish: unused,
				consume: unused,
				ack: unused,
				nack: unused,
				compact: unused,
				events: unused,
			},
			{
				limitsGrant: createDurableMessagingLimitsGrant(),
				lifecycle: createDurableMessagingLifecycle(),
				authorize: () => true,
			},
		);
		const entries = [
			["kv", BINDLE_KV_WIT_INTERFACE, kv.wit],
			["bucket", BINDLE_BUCKET_WIT_INTERFACE, bucket.wit],
			["queue", DURABLE_QUEUE_WIT_INTERFACE, queue],
			["topics", DURABLE_MESSAGING_WIT_INTERFACE, topics],
		] as const;
		for (let mask = 1; mask < 16; mask++) {
			const chosen = entries.filter(
				(_entry, index) => (mask & (1 << index)) !== 0,
			);
			const hosts = Object.fromEntries(
				chosen.map(([key, _name, host]) => [key, host]),
			);
			const imports = chosen.map(([_key, name]) => name);
			const candidate = {
				digest: `sha256:${"d".repeat(64)}`,
				imports,
				instantiate: () => "ready",
			};
			expect(
				await instantiateBindleAsync(hosts, {
					component: candidate,
					verify: (_component, captured) =>
						chosen.every(
							([key, _name, host]) =>
								Object.getOwnPropertyDescriptor(captured, key)?.value === host,
						),
				}),
			).toEqual({ status: "started", value: "ready" });
			const missing = entries.find(
				(_entry, index) => (mask & (1 << index)) === 0,
			);
			if (missing)
				await expect(
					instantiateBindleAsync(hosts, {
						component: { ...candidate, imports: [...imports, missing[1]] },
						verify: () => true,
					}),
				).rejects.toThrow("bindle_async.async_interface_unverified");
		}
		const candidate = {
			digest: `sha256:${"d".repeat(64)}`,
			imports: [BINDLE_KV_WIT_INTERFACE],
			instantiate: () => "ready",
		};
		await expect(
			instantiateBindleAsync({}, { component: candidate, verify: () => true }),
		).rejects.toThrow("bindle_async.invalid_component");
		await expect(
			instantiateBindleAsync(
				{ kv: kv.wit, extra: queue },
				{ component: candidate, verify: () => true },
			),
		).rejects.toThrow("bindle_async.invalid_component");
		let getterCalled = false;
		const accessor = Object.defineProperty({}, "kv", {
			enumerable: true,
			get() {
				getterCalled = true;
				return kv.wit;
			},
		});
		await expect(
			instantiateBindleAsync(accessor, {
				component: candidate,
				verify: () => true,
			}),
		).rejects.toThrow("bindle_async.invalid_component");
		expect(getterCalled).toBe(false);
	} finally {
		vi.unstubAllGlobals();
	}
});

it("fences only the selected scopes when a subset start times out", async () => {
	vi.stubGlobal("WebAssembly", { Suspending: () => {}, promising: () => {} });
	try {
		const { kv, bucket } = fixture();
		const pending = instantiateBindleAsync(
			{ kv: kv.wit },
			{
				component: {
					digest: `sha256:${"e".repeat(64)}`,
					imports: [BINDLE_KV_WIT_INTERFACE],
					instantiate: async () => {
						await new Promise(() => {});
					},
				},
				verify: () => true,
				timeoutMs: 20,
			},
		);
		expect(await pending).toEqual({ status: "unknown" });
		expect(await kv.wit.get("key")).toEqual({
			tag: "denied",
			val: "forbidden",
		});
		expect(await bucket.wit.read("key")).toEqual({ tag: "ok", val: undefined });
	} finally {
		vi.unstubAllGlobals();
	}
});

it("fences both scopes after an unresolved start and rejects concurrent starts", async () => {
	vi.stubGlobal("WebAssembly", { Suspending: () => {}, promising: () => {} });
	try {
		const { kv, bucket } = fixture();
		const stuck = {
			...component,
			instantiate: async () => {
				await new Promise(() => {});
				return "ready";
			},
		};
		const pending = instantiateBindleStorageAsync(kv.wit, bucket.wit, {
			component: stuck,
			verify: () => true,
			timeoutMs: 20,
		});
		expect(
			await instantiateBindleKvAsync(kv.wit, {
				component: { ...component, imports: [BINDLE_KV_WIT_INTERFACE] },
				verify: () => true,
			}),
		).toEqual({ status: "busy" });
		expect(await pending).toEqual({ status: "unknown" });
		expect(await kv.wit.get("x")).toEqual({ tag: "denied", val: "forbidden" });
		expect(await bucket.wit.read("x")).toEqual({
			tag: "denied",
			val: "forbidden",
		});
		expect(
			await instantiateBindleStorageAsync(kv.wit, bucket.wit, {
				component,
				verify: () => true,
			}),
		).toEqual({ status: "unknown" });
	} finally {
		vi.unstubAllGlobals();
	}
});

it("keeps a late mutation unknown when either startup scope is unresolved", async () => {
	vi.stubGlobal("WebAssembly", { Suspending: () => {}, promising: () => {} });
	let settle: (value: { status: "ok"; value: undefined }) => void = () => {};
	const port: AsyncKvPort = {
		get: async () => ({ status: "ok", value: undefined }),
		set: () =>
			new Promise((resolve) => {
				settle = resolve;
			}),
		delete: async () => ({ status: "ok", value: undefined }),
	};
	try {
		const { kv, bucket } = fixture(port);
		let mutation: Promise<unknown> | undefined;
		const result = await instantiateBindleStorageAsync(kv.wit, bucket.wit, {
			component: {
				...component,
				instantiate: () => {
					mutation = kv.wit.set("session", new Uint8Array([1]));
					return "ready";
				},
			},
			verify: () => true,
		});
		expect(result).toEqual({ status: "unknown" });
		settle({ status: "ok", value: undefined });
		expect(await mutation).toEqual({ tag: "unknown", val: undefined });
		expect(await bucket.wit.read("file")).toEqual({
			tag: "denied",
			val: "forbidden",
		});
	} finally {
		vi.unstubAllGlobals();
	}
});

it("starts three verified scopes together and fences every scope on timeout", async () => {
	vi.stubGlobal("WebAssembly", { Suspending: () => {}, promising: () => {} });
	try {
		const { kv, bucket } = fixture();
		const unavailable = async () => {
			throw new Error("unused");
		};
		const port: DurableQueue = {
			limits: unavailable,
			enqueue: unavailable,
			dequeue: unavailable,
			complete: unavailable,
			release: unavailable,
			extendLease: unavailable,
		};
		const queue = createDurableQueueWitHost(port, {
			limits: DURABLE_QUEUE_MAX_LIMITS,
			maxInFlight: 1,
			timeoutMs: 1000,
			now: () => 1000,
			authorize: () => true,
		});
		const all = {
			digest: `sha256:${"b".repeat(64)}`,
			imports: [
				BINDLE_KV_WIT_INTERFACE,
				BINDLE_BUCKET_WIT_INTERFACE,
				DURABLE_QUEUE_WIT_INTERFACE,
			],
			instantiate: () => "ready",
		};
		await expect(
			instantiateBindleStorageQueueAsync(kv.wit, bucket.wit, queue, {
				component: { ...all, imports: all.imports.slice(0, 2) },
				verify: () => true,
			}),
		).rejects.toThrow("bindle_storage_queue.async_interface_unverified");
		expect(
			await instantiateBindleStorageQueueAsync(kv.wit, bucket.wit, queue, {
				component: all,
				verify: (_candidate, hosts) =>
					hosts.kv === kv.wit &&
					hosts.bucket === bucket.wit &&
					hosts.queue === queue,
			}),
		).toEqual({ status: "started", value: "ready" });
		const pending = instantiateBindleStorageQueueAsync(
			kv.wit,
			bucket.wit,
			queue,
			{
				component: {
					...all,
					instantiate: async () => {
						await new Promise(() => {});
						return "ready";
					},
				},
				verify: () => true,
				timeoutMs: 20,
			},
		);
		expect(await pending).toEqual({ status: "unknown" });
		expect(await kv.wit.get("key")).toEqual({
			tag: "denied",
			val: "forbidden",
		});
		expect(await bucket.wit.read("key")).toEqual({
			tag: "denied",
			val: "forbidden",
		});
		expect(await queue.limits()).toEqual({ tag: "unavailable" });
	} finally {
		vi.unstubAllGlobals();
	}
});

it("shares startup and fencing across topic, queue and both storage scopes", async () => {
	vi.stubGlobal("WebAssembly", { Suspending: () => {}, promising: () => {} });
	try {
		const { kv, bucket } = fixture();
		const unused = async () => {
			throw new Error("unused");
		};
		const queuePort: DurableQueue = {
			limits: unused,
			enqueue: unused,
			dequeue: unused,
			complete: unused,
			release: unused,
			extendLease: unused,
		};
		const queue = createDurableQueueWitHost(queuePort, {
			limits: DURABLE_QUEUE_MAX_LIMITS,
			maxInFlight: 1,
			timeoutMs: 1000,
			now: () => 1000,
			authorize: () => true,
		});
		const topicPort: DurableMessaging = {
			limits: DURABLE_MESSAGING_LIMITS,
			ensureTopic: unused,
			ensureSubscription: unused,
			publish: unused,
			consume: unused,
			ack: unused,
			nack: unused,
			compact: unused,
			events: unused,
		};
		const topics = createDurableMessagingWitHost(topicPort, {
			limitsGrant: createDurableMessagingLimitsGrant(),
			lifecycle: createDurableMessagingLifecycle(),
			authorize: () => true,
		});
		const all = {
			digest: `sha256:${"c".repeat(64)}`,
			imports: [
				BINDLE_KV_WIT_INTERFACE,
				BINDLE_BUCKET_WIT_INTERFACE,
				DURABLE_QUEUE_WIT_INTERFACE,
				DURABLE_MESSAGING_WIT_INTERFACE,
			],
			instantiate: () => "ready",
		};
		await expect(
			instantiateBindleMessagingStorageAsync(
				kv.wit,
				bucket.wit,
				queue,
				topics,
				{
					component: { ...all, imports: all.imports.slice(0, 3) },
					verify: () => true,
				},
			),
		).rejects.toThrow("bindle_messaging_storage.async_interface_unverified");
		expect(
			await instantiateBindleMessagingStorageAsync(
				kv.wit,
				bucket.wit,
				queue,
				topics,
				{
					component: all,
					verify: (_candidate, hosts) =>
						hosts.kv === kv.wit &&
						hosts.bucket === bucket.wit &&
						hosts.queue === queue &&
						hosts.topics === topics,
				},
			),
		).toEqual({ status: "started", value: "ready" });
		const pending = instantiateBindleMessagingStorageAsync(
			kv.wit,
			bucket.wit,
			queue,
			topics,
			{
				component: {
					...all,
					instantiate: async () => {
						await new Promise(() => {});
						return "ready";
					},
				},
				verify: () => true,
				timeoutMs: 20,
			},
		);
		expect(
			await instantiateDurableMessagingAsync(topics, {
				component: { ...all, imports: [DURABLE_MESSAGING_WIT_INTERFACE] },
				verify: () => true,
			}),
		).toEqual({ status: "busy" });
		expect(await pending).toEqual({ status: "unknown" });
		expect(await kv.wit.get("key")).toEqual({
			tag: "denied",
			val: "forbidden",
		});
		expect(await bucket.wit.read("key")).toEqual({
			tag: "denied",
			val: "forbidden",
		});
		expect(await queue.limits()).toEqual({ tag: "unavailable" });
		expect(await topics.limits()).toEqual({ tag: "unavailable" });
	} finally {
		vi.unstubAllGlobals();
	}
});

it.each(["throws", "fires synchronously", "fires then throws"] as const)(
	"fences every selected scope when the shared startup timer %s",
	async (mode) => {
		vi.resetModules();
		vi.stubGlobal("WebAssembly", { Suspending: () => {}, promising: () => {} });
		const timer = vi.spyOn(globalThis, "setTimeout");
		timer.mockImplementationOnce((callback) => {
			if (mode === "throws") throw new Error("timer unavailable");
			callback();
			if (mode === "fires then throws") throw new Error("timer unavailable");
			return 0 as never;
		});
		try {
			const kvModule = await import("../src/bindle-kv-host.js");
			const bucketModule = await import("../src/bindle-bucket-host.js");
			const storageModule = await import("../src/bindle-storage-component.js");
			const port: AsyncKvPort = {
				get: async () => ({ status: "ok", value: undefined }),
				set: async () => ({ status: "ok", value: undefined }),
				delete: async () => ({ status: "ok", value: undefined }),
			};
			const options = { maxInFlight: 2, timeoutMs: 1000, verify: () => true };
			const kv = kvModule.createBindleKvScope(graph, "sessions", port, options);
			const bucket = bucketModule.createBindleBucketScope(
				graph,
				"assets",
				port,
				options,
			);
			const instantiate = vi.fn(() => "ready");
			expect(
				await storageModule.instantiateBindleStorageAsync(kv.wit, bucket.wit, {
					component: { ...component, instantiate },
					verify: () => true,
				}),
			).toEqual({ status: "unknown" });
			expect(instantiate).not.toHaveBeenCalled();
			expect(await kv.wit.get("x")).toEqual({
				tag: "denied",
				val: "forbidden",
			});
			expect(await bucket.wit.read("x")).toEqual({
				tag: "denied",
				val: "forbidden",
			});
		} finally {
			timer.mockRestore();
			vi.unstubAllGlobals();
			vi.resetModules();
		}
	},
);
