import { afterEach, expect, it, vi } from "vitest";
import {
	registerAsyncComponentHost,
	startAsyncComponent,
} from "../src/bindle-async-component.js";
import { instantiateBindleAsync } from "../src/bindle-storage-component.js";
import {
	instantiateBindleWebSocketAsync,
	WEBSOCKET_WIT_INTERFACE,
} from "../src/bindle-websocket-component.js";
import { createWebSocketWitHost } from "../src/websocket-wit-host.js";

const limits = {
	connections: 2,
	topicsPerConnection: 2,
	frameBytes: 100,
	inFlight: 2,
	sendTimeoutMs: 50,
};
const makeHost = () =>
	createWebSocketWitHost({ scope: "activation", limits, allow: ["send"] });
const digest = `sha256:${"a".repeat(64)}`;
afterEach(() => vi.unstubAllGlobals());
function enableAsync() {
	vi.stubGlobal("WebAssembly", { Suspending: () => {}, promising: () => {} });
}
it("starts an attested component with the exact WebSocket import", async () => {
	enableAsync();
	const host = makeHost();
	const component = {
		digest,
		imports: [WEBSOCKET_WIT_INTERFACE],
		instantiate: async (imports: {
			readonly [WEBSOCKET_WIT_INTERFACE]: typeof host.wit;
		}) => imports[WEBSOCKET_WIT_INTERFACE].limits(),
	};
	const result = await instantiateBindleWebSocketAsync(host.wit, {
		component,
		verify: (candidate, selected) =>
			candidate.digest === digest && selected === host.wit,
	});
	expect(result).toMatchObject({
		status: "started",
		value: { tag: "available" },
	});
});
it("supports the generic composed starter and rejects an unbound WebSocket import", async () => {
	enableAsync();
	const host = makeHost();
	const result = await instantiateBindleAsync(
		{ websocket: host.wit },
		{
			component: {
				digest,
				imports: [WEBSOCKET_WIT_INTERFACE],
				instantiate: () => "ready",
			},
			verify: () => true,
		},
	);
	expect(result).toEqual({ status: "started", value: "ready" });
	const kv = {
		get: async () => ({ tag: "ok", val: undefined }) as const,
		set: async () => ({ tag: "ok" }) as const,
		delete: async () => ({ tag: "ok" }) as const,
	};
	registerAsyncComponentHost(kv, {
		available: () => true,
		occupied: () => false,
		fail: () => {},
		starting: false,
		unresolved: false,
		deadline: 0,
	});
	const both = await instantiateBindleAsync(
		{ websocket: host.wit, kv },
		{
			component: {
				digest,
				imports: [WEBSOCKET_WIT_INTERFACE, "hobo:keyvalue/store@0.1.0"],
				instantiate: (imports) =>
					imports[WEBSOCKET_WIT_INTERFACE] === host.wit &&
					imports["hobo:keyvalue/store@0.1.0"] === kv,
			},
			verify: () => true,
		},
	);
	expect(both).toEqual({ status: "started", value: true });
	const composed = await startAsyncComponent(
		host.wit,
		{
			component: {
				digest,
				imports: [WEBSOCKET_WIT_INTERFACE, "hobo:keyvalue/store@0.1.0"],
				instantiate: () => "ready",
			},
			verify: () => true,
		},
		{
			interfaceName: WEBSOCKET_WIT_INTERFACE,
			alias: "hobo:websocket/sockets",
			errorPrefix: "test",
		},
	).catch((error: Error) => error.message);
	expect(composed).toContain("async_interface_unverified");
	const other = {};
	registerAsyncComponentHost(other, {
		available: () => true,
		occupied: () => false,
		fail: () => {},
		starting: false,
		unresolved: false,
		deadline: 0,
	});
	await expect(
		startAsyncComponent(
			other,
			{
				component: {
					digest,
					imports: ["example:port/a@0.1.0", WEBSOCKET_WIT_INTERFACE],
					instantiate: () => "ready",
				},
				verify: () => true,
			},
			{
				interfaceName: "example:port/a@0.1.0",
				alias: "example:port/a",
				errorPrefix: "test",
			},
		),
	).rejects.toThrow("async_interface_unverified");
});
it("blocks admission while starting and retires a host after startup timeout", async () => {
	enableAsync();
	const host = makeHost();
	let finish: () => void = () => {};
	const start = instantiateBindleWebSocketAsync(host.wit, {
		component: {
			digest,
			imports: [WEBSOCKET_WIT_INTERFACE],
			instantiate: () =>
				new Promise<void>((resolve) => {
					finish = resolve;
				}),
		},
		verify: () => true,
		timeoutMs: 15,
	});
	await Promise.resolve();
	expect(host.reserve("peer")).toEqual({ kind: "unavailable" });
	expect(await start).toEqual({ status: "unknown" });
	expect(host.reserve("peer")).toEqual({ kind: "unavailable" });
	expect(await host.wit.limits()).toEqual({ tag: "unavailable" });
	finish();
});
it("does not start while live connections occupy the host", async () => {
	enableAsync();
	const host = makeHost();
	const attached = host.attach("peer", { send: async () => "unknown" });
	if (attached.kind !== "attached") throw new Error("attach failed");
	const options = {
		component: {
			digest,
			imports: [WEBSOCKET_WIT_INTERFACE],
			instantiate: () => "ready",
		},
		verify: () => true,
	};
	expect(await instantiateBindleWebSocketAsync(host.wit, options)).toEqual({
		status: "busy",
	});
	host.detach(attached.connection);
	expect(await instantiateBindleWebSocketAsync(host.wit, options)).toEqual({
		status: "started",
		value: "ready",
	});
});
