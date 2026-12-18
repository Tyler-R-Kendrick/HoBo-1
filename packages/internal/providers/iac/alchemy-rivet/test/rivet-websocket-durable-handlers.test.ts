import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { WebSocket } from "@alchemy.run/rivet";
import { createWebSocketComponentCallbacks } from "@hobo/runtime-core/websocket-component-callbacks";
import { createWebSocketWitHost } from "@hobo/runtime-core/websocket-wit-host";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import { expect, it, vi } from "vitest";
import { createRivetWebSocketDurableHandlers } from "../src/rivet-websocket-durable-handlers.js";

const require = createRequire(import.meta.url);
const root = dirname(require.resolve("@alchemy.run/rivet/package.json"));
const { PendingWebSocket } = await import(
	pathToFileURL(join(root, "lib/internal/Sockets.js")).href
);
const upgradeRequest = HttpServerRequest.fromWeb(
	new Request("https://example.test/", { headers: { upgrade: "websocket" } }),
);

it.each(["rejected", "unknown"] as const)(
	"closes an upgraded socket when the open callback is %s",
	async (result) => {
		const host = createWebSocketWitHost({
			scope: "instance",
			limits: {
				connections: 1,
				topicsPerConnection: 1,
				frameBytes: 100,
				inFlight: 2,
				sendTimeoutMs: 1000,
			},
			allow: ["accept"],
		});
		const callbacks = createWebSocketComponentCallbacks(
			host,
			{
				onOpen: async () =>
					result === "unknown"
						? { tag: "unknown" }
						: { tag: "rejected", val: "forbidden" },
				onMessage: async () => ({ tag: "handled" }),
				onClose: async () => ({ tag: "handled" }),
			},
			{ inFlight: 1, timeoutMs: 1000 },
		);
		const close = vi.fn(() => Effect.void);
		const socket: WebSocket = {
			tags: [],
			send: () => Effect.void,
			close,
			serializeAttachment: () => {},
			deserializeAttachment: () => null,
		};
		const observations: unknown[] = [];
		const handlers = createRivetWebSocketDurableHandlers(host, callbacks, {
			nextConnection: () => ({ id: "one", metadata: { path: "/" } }),
			observe: (event) => {
				observations.push(event);
			},
		});
		if (!handlers.fetch) throw new Error("missing fetch");
		await Effect.runPromise(
			handlers.fetch.pipe(
				Effect.provideService(
					HttpServerRequest.HttpServerRequest,
					upgradeRequest,
				),
				Effect.provideService(PendingWebSocket, {
					accept: () => Effect.succeed(socket),
				}),
			),
		);
		expect(close).toHaveBeenCalledWith(
			result === "unknown" ? 1011 : 1008,
			expect.any(String),
		);
		expect(observations).toContainEqual({
			event: "open",
			outcome:
				result === "unknown"
					? { tag: "unknown" }
					: { tag: "rejected", val: "forbidden" },
		});
	},
);

it("closes a socket after an unknown message outcome before notifying the observer", async () => {
	const host = createWebSocketWitHost({
		scope: "instance",
		limits: {
			connections: 1,
			topicsPerConnection: 1,
			frameBytes: 100,
			inFlight: 2,
			sendTimeoutMs: 1000,
		},
		allow: ["accept"],
	});
	const callbacks = createWebSocketComponentCallbacks(
		host,
		{
			onOpen: async () => ({ tag: "handled" }),
			onMessage: async () => ({ tag: "unknown" }),
			onClose: async () => ({ tag: "handled" }),
		},
		{ inFlight: 1, timeoutMs: 1000 },
	);
	const close = vi.fn(() => Effect.void);
	const socket: WebSocket = {
		tags: [],
		send: () => Effect.void,
		close,
		serializeAttachment: () => {},
		deserializeAttachment: () => null,
	};
	const observations: unknown[] = [];
	const handlers = createRivetWebSocketDurableHandlers(host, callbacks, {
		nextConnection: () => ({ id: "one", metadata: { path: "/" } }),
		observe: (event) => {
			observations.push(event);
			if (event.event === "message") {
				expect(close).toHaveBeenCalledWith(1011, "callback outcome unknown");
			}
		},
	});
	if (!handlers.fetch || !handlers.webSocketMessage)
		throw new Error("missing handlers");
	await Effect.runPromise(
		handlers.fetch.pipe(
			Effect.provideService(
				HttpServerRequest.HttpServerRequest,
				upgradeRequest,
			),
			Effect.provideService(PendingWebSocket, {
				accept: () => Effect.succeed(socket),
			}),
		),
	);
	await Effect.runPromise(handlers.webSocketMessage(socket, "hello"));
	expect(observations).toContainEqual({
		event: "message",
		outcome: { tag: "unknown" },
	});
	expect(host.isAvailable()).toBe(false);
});

it("rejects a non-upgrade request without invoking native upgrade or allocating an ID", async () => {
	const host = createWebSocketWitHost({
		scope: "instance",
		limits: {
			connections: 1,
			topicsPerConnection: 1,
			frameBytes: 100,
			inFlight: 1,
			sendTimeoutMs: 1000,
		},
		allow: ["accept"],
	});
	const callbacks = createWebSocketComponentCallbacks(
		host,
		{
			onOpen: async () => ({ tag: "handled" }),
			onMessage: async () => ({ tag: "handled" }),
			onClose: async () => ({ tag: "handled" }),
		},
		{ inFlight: 1, timeoutMs: 1000 },
	);
	const nextConnection = vi.fn(() => ({ id: "one", metadata: { path: "/" } }));
	const observe = vi.fn();
	const handlers = createRivetWebSocketDurableHandlers(host, callbacks, {
		nextConnection,
		observe,
	});
	if (!handlers.fetch) throw new Error("missing fetch");
	const response = await Effect.runPromise(
		handlers.fetch.pipe(
			Effect.provideService(
				HttpServerRequest.HttpServerRequest,
				HttpServerRequest.fromWeb(new Request("https://example.test/")),
			),
		),
	);
	expect(response.status).toBe(426);
	expect(nextConnection).not.toHaveBeenCalled();
	expect(observe).toHaveBeenCalledWith({
		event: "admission",
		outcome: { kind: "not-upgrade" },
	});
});
