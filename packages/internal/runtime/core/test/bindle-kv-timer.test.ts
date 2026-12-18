import { performance } from "node:perf_hooks";
import { expect, it, vi } from "vitest";

const graph = {
	bindleName: "shop",
	applicationName: "web",
	resources: {
		web: { name: "web", kind: "web", declaredAllow: [], dependsOn: ["kv"] },
		cache: {
			name: "cache",
			kind: "kv",
			declaredAllow: ["get", "set"],
			dependsOn: [],
		},
	},
	edges: [{ from: "web", to: "cache" }],
};

it.each(["throws", "fires synchronously"] as const)(
	"does not dispatch or retain capacity when timer setup %s",
	async (mode) => {
		vi.resetModules();
		const timer = vi.spyOn(globalThis, "setTimeout");
		timer.mockImplementationOnce((callback) => {
			if (mode === "throws") throw new Error("timer unavailable");
			callback();
			return 0 as never;
		});
		try {
			const { createBindleKvScope } = await import("../src/bindle-kv-host.js");
			const set = vi.fn(async () => ({
				status: "ok" as const,
				value: undefined,
			}));
			const scope = createBindleKvScope(
				graph,
				"cache",
				{
					get: async () => ({ status: "ok", value: undefined }),
					set,
					delete: async () => ({ status: "ok", value: undefined }),
				},
				{ maxInFlight: 1, timeoutMs: 1000, verify: () => true },
			);
			expect(await scope.store.set("key", new Uint8Array([1]))).toEqual({
				status: "denied",
				code: "unavailable",
			});
			expect(set).not.toHaveBeenCalled();
			expect(await scope.store.set("key", new Uint8Array([1]))).toEqual({
				status: "ok",
				value: undefined,
			});
			expect(set).toHaveBeenCalledTimes(1);
		} finally {
			timer.mockRestore();
			vi.resetModules();
		}
	},
);

it("does not lose a completed result when timer cancellation throws", async () => {
	vi.resetModules();
	const cancel = vi.spyOn(globalThis, "clearTimeout").mockImplementation(() => {
		throw new Error("timer cancellation unavailable");
	});
	try {
		const { createBindleKvScope } = await import("../src/bindle-kv-host.js");
		const scope = createBindleKvScope(
			graph,
			"cache",
			{
				get: async () => ({ status: "ok", value: undefined }),
				set: async () => ({ status: "ok", value: undefined }),
				delete: async () => ({ status: "ok", value: undefined }),
			},
			{ maxInFlight: 1, timeoutMs: 1000, verify: () => true },
		);
		expect(await scope.store.set("key", new Uint8Array([1]))).toEqual({
			status: "ok",
			value: undefined,
		});
		expect(await scope.store.set("key", new Uint8Array([1]))).toEqual({
			status: "ok",
			value: undefined,
		});
	} finally {
		cancel.mockRestore();
		vi.resetModules();
	}
});

it("returns an explicit WIT denial when a timer cannot be armed", async () => {
	vi.resetModules();
	const timer = vi
		.spyOn(globalThis, "setTimeout")
		.mockImplementationOnce(() => {
			throw new Error("timer unavailable");
		});
	try {
		const { createBindleKvScope } = await import("../src/bindle-kv-host.js");
		const set = vi.fn(async () => ({
			status: "ok" as const,
			value: undefined,
		}));
		const scope = createBindleKvScope(
			graph,
			"cache",
			{
				get: async () => ({ status: "ok", value: undefined }),
				set,
				delete: async () => ({ status: "ok", value: undefined }),
			},
			{ maxInFlight: 1, timeoutMs: 1000, verify: () => true },
		);
		expect(await scope.wit.set("key", new Uint8Array([1]))).toEqual({
			tag: "denied",
			val: "unavailable",
		});
		expect(set).not.toHaveBeenCalled();
	} finally {
		timer.mockRestore();
		vi.resetModules();
	}
});

it("does not dispatch when the deadline expires while arming the timer", async () => {
	vi.resetModules();
	let now = 0;
	const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
	const timer = vi.spyOn(globalThis, "setTimeout");
	timer.mockImplementationOnce(() => {
		now = 1000;
		return 0 as never;
	});
	try {
		const { createBindleKvScope } = await import("../src/bindle-kv-host.js");
		const set = vi.fn(async () => ({
			status: "ok" as const,
			value: undefined,
		}));
		const scope = createBindleKvScope(
			graph,
			"cache",
			{
				get: async () => ({ status: "ok", value: undefined }),
				set,
				delete: async () => ({ status: "ok", value: undefined }),
			},
			{ maxInFlight: 1, timeoutMs: 1000, verify: () => true },
		);
		expect(await scope.store.set("key", new Uint8Array([1]))).toEqual({
			status: "denied",
			code: "unavailable",
		});
		expect(set).not.toHaveBeenCalled();
		expect(await scope.store.set("key", new Uint8Array([1]))).toEqual({
			status: "ok",
			value: undefined,
		});
		expect(set).toHaveBeenCalledTimes(1);
	} finally {
		timer.mockRestore();
		clock.mockRestore();
		vi.resetModules();
	}
});

it.each(["throws", "fires synchronously", "fires then throws"] as const)(
	"does not start a component when its startup timer %s",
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
			const {
				createBindleKvScope,
				instantiateBindleKvAsync,
				BINDLE_KV_WIT_INTERFACE,
			} = await import("../src/bindle-kv-host.js");
			const scope = createBindleKvScope(
				graph,
				"cache",
				{
					get: async () => ({ status: "ok", value: undefined }),
					set: async () => ({ status: "ok", value: undefined }),
					delete: async () => ({ status: "ok", value: undefined }),
				},
				{ maxInFlight: 1, timeoutMs: 1000, verify: () => true },
			);
			const instantiate = vi.fn(() => "ready");
			const component = {
				digest: `sha256:${"a".repeat(64)}`,
				imports: [BINDLE_KV_WIT_INTERFACE],
				instantiate,
			};
			expect(
				await instantiateBindleKvAsync(scope.wit, {
					component,
					verify: () => true,
				}),
			).toEqual({ status: "unknown" });
			expect(instantiate).not.toHaveBeenCalled();
			expect(
				await instantiateBindleKvAsync(scope.wit, {
					component,
					verify: () => true,
				}),
			).toEqual({ status: "unknown" });
		} finally {
			timer.mockRestore();
			vi.unstubAllGlobals();
			vi.resetModules();
		}
	},
);

it("keeps a started component usable when startup timer cancellation throws", async () => {
	vi.resetModules();
	vi.stubGlobal("WebAssembly", { Suspending: () => {}, promising: () => {} });
	let fire: () => void = () => {
		throw new Error("startup timer was not armed");
	};
	const timer = vi.spyOn(globalThis, "setTimeout");
	timer.mockImplementationOnce((callback) => {
		fire = callback;
		return 0 as never;
	});
	const cancel = vi.spyOn(globalThis, "clearTimeout").mockImplementation(() => {
		throw new Error("timer cancellation unavailable");
	});
	try {
		const {
			createBindleKvScope,
			instantiateBindleKvAsync,
			BINDLE_KV_WIT_INTERFACE,
		} = await import("../src/bindle-kv-host.js");
		const scope = createBindleKvScope(
			graph,
			"cache",
			{
				get: async () => ({ status: "ok", value: undefined }),
				set: async () => ({ status: "ok", value: undefined }),
				delete: async () => ({ status: "ok", value: undefined }),
			},
			{ maxInFlight: 1, timeoutMs: 1000, verify: () => true },
		);
		const component = {
			digest: `sha256:${"a".repeat(64)}`,
			imports: [BINDLE_KV_WIT_INTERFACE],
			instantiate: () => "ready",
		};
		expect(
			await instantiateBindleKvAsync(scope.wit, {
				component,
				verify: () => true,
				timeoutMs: 1000,
			}),
		).toEqual({ status: "started", value: "ready" });
		fire();
		expect(await scope.wit.get("key")).toEqual({ tag: "ok", val: undefined });
	} finally {
		cancel.mockRestore();
		timer.mockRestore();
		vi.unstubAllGlobals();
		vi.resetModules();
	}
});
