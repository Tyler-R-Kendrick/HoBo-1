import { afterEach, expect, it, vi } from "vitest";
import { instantiateBindleWebSocketApplication } from "../src/bindle-websocket-application.js";
import { WEBSOCKET_WIT_INTERFACE } from "../src/bindle-websocket-component.js";
import {
	createWebSocketComponentCallbacks,
	ownsWebSocketComponentCallbacks,
} from "../src/websocket-component-callbacks.js";
import { createWebSocketWitHost } from "../src/websocket-wit-host.js";

afterEach(() => vi.unstubAllGlobals());
const handler = {
	onOpen: async () => ({ tag: "handled" }) as const,
	onMessage: async () => ({ tag: "handled" }) as const,
	onClose: async () => ({ tag: "handled" }) as const,
};
const host = () =>
	createWebSocketWitHost({
		scope: "activation",
		limits: {
			connections: 1,
			topicsPerConnection: 1,
			frameBytes: 100,
			inFlight: 1,
			sendTimeoutMs: 100,
		},
		allow: ["accept"],
	});
/* oxlint-disable anti-slop/no-object-parameters */
const options = (value: object) => ({
	component: {
		digest: `sha256:${"a".repeat(64)}`,
		imports: [WEBSOCKET_WIT_INTERFACE],
		instantiate: () => value,
	},
	verify: () => true,
	callbacks: { inFlight: 1, timeoutMs: 100 },
});
/* oxlint-enable anti-slop/no-object-parameters */
it("starts an attested handler and exposes its bounded callbacks", async () => {
	vi.stubGlobal("WebAssembly", { Suspending: () => {}, promising: () => {} });
	const scope = host();
	const started = await instantiateBindleWebSocketApplication(
		scope,
		options({ "hobo:websocket/handler@0.1.0": handler }),
	);
	expect(started.status).toBe("started");
	if (started.status !== "started") throw new Error("component did not start");
	const attached = scope.attach("peer", { send: async () => "accepted" });
	if (attached.kind !== "attached") throw new Error("attach failed");
	const peer = scope.connectionRef(attached.connection);
	if (!peer) throw new Error("peer missing");
	expect(await started.callbacks.onOpen(peer, { path: "/" })).toEqual({
		tag: "handled",
	});
	expect(ownsWebSocketComponentCallbacks(scope, started.callbacks)).toBe(true);
	expect(ownsWebSocketComponentCallbacks(host(), started.callbacks)).toBe(
		false,
	);
	expect(() =>
		createWebSocketComponentCallbacks(scope, handler, {
			inFlight: 1,
			timeoutMs: 100,
		}),
	).toThrow("already bound");
	const instantiate = vi.fn(() => ({ handler }));
	const again = options({ handler });
	expect(
		await instantiateBindleWebSocketApplication(scope, {
			...again,
			component: { ...again.component, instantiate },
		}),
	).toEqual({ status: "busy" });
	expect(instantiate).not.toHaveBeenCalled();
});
it("retires the host for absent, ambiguous or accessor-based handlers", async () => {
	vi.stubGlobal("WebAssembly", { Suspending: () => {}, promising: () => {} });
	let invoked = false;
	const accessor = Object.defineProperty({}, "handler", {
		get() {
			invoked = true;
			return handler;
		},
	});
	const badHandler = Object.defineProperty({ ...handler }, "onOpen", {
		get() {
			invoked = true;
			return handler.onOpen;
		},
	});
	for (const value of [
		{},
		{ handler: {}, "hobo:websocket/handler@0.1.0": handler },
		accessor,
		{ handler: badHandler },
		{ handler: new Proxy(handler, {}) },
	]) {
		const scope = host();
		expect(
			await instantiateBindleWebSocketApplication(scope, options(value)),
		).toEqual({ status: "invalid-handler" });
		expect(scope.isAvailable()).toBe(false);
	}
	expect(invoked).toBe(false);
});

it("rejects invalid callback limits before starting the component", async () => {
	const scope = host();
	const instantiate = vi.fn(() => ({ handler }));
	const input = options({ handler });
	await expect(
		instantiateBindleWebSocketApplication(scope, {
			...input,
			component: { ...input.component, instantiate },
			callbacks: { inFlight: 0, timeoutMs: 100 },
		}),
	).rejects.toThrow("Invalid WebSocket callback limits");
	expect(instantiate).not.toHaveBeenCalled();
	expect(scope.isAvailable()).toBe(true);
});

it("captures callback limits before asynchronous startup", async () => {
	vi.stubGlobal("WebAssembly", { Suspending: () => {}, promising: () => {} });
	const scope = host();
	let begin!: () => void;
	const begun = new Promise<void>((resolve) => {
		begin = resolve;
	});
	let finish!: () => void;
	const wait = new Promise<void>((resolve) => {
		finish = resolve;
	});
	const input = options({ handler });
	const start = instantiateBindleWebSocketApplication(scope, {
		...input,
		component: {
			...input.component,
			instantiate: async () => {
				begin();
				await wait;
				return { handler };
			},
		},
	});
	await begun;
	input.callbacks.inFlight = 0;
	input.callbacks.timeoutMs = 0;
	finish();
	expect((await start).status).toBe("started");
});
