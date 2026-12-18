/* oxlint-disable anti-slop/no-runtime-typeof */
import { once } from "node:events";
import { createWebSocketWitHost } from "@hobo/runtime-core/websocket-wit-host";
import { afterEach, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { bindRivetWebSocketComponent } from "../src/rivet-websocket-component.js";
import { createRivetWebSocketOutboundDriver } from "../src/rivet-websocket-outbound.js";

const servers: WebSocketServer[] = [];
afterEach(async () => {
	for (const server of servers.splice(0)) {
		for (const client of server.clients) client.terminate();
		await new Promise<void>((resolve, reject) =>
			server.close((error) => (error ? reject(error) : resolve())),
		);
	}
});
async function server() {
	const result = new WebSocketServer({ port: 0, host: "127.0.0.1" });
	servers.push(result);
	await once(result, "listening");
	const address = result.address();
	if (!address || typeof address === "string")
		throw new Error("missing server address");
	return { server: result, endpoint: `ws://127.0.0.1:${address.port}` };
}
function setup(
	verify: (endpoint: string) => boolean,
	frameBytes = 100,
	handleMessage?: () => Promise<void>,
) {
	const host = createWebSocketWitHost({
		scope: "outbound",
		allow: ["connect", "send", "close"],
		limits: {
			connections: 1,
			topicsPerConnection: 1,
			frameBytes,
			inFlight: 2,
			sendTimeoutMs: 1000,
		},
		outboundDriver: createRivetWebSocketOutboundDriver({
			verify,
			frameBytes,
			pendingFrames: 4,
		}),
	});
	const onMessage = vi.fn(async () => {
		await handleMessage?.();
		return { tag: "handled" } as const;
	});
	const onClose = vi.fn(async () => ({ tag: "handled" }) as const);
	bindRivetWebSocketComponent(
		host,
		{
			onOpen: async () => ({ tag: "handled" }),
			onMessage,
			onClose,
		},
		{ inFlight: 2, timeoutMs: 1000 },
	);
	return { host, onMessage, onClose };
}

it("connects to a real socket, routes frames, and releases capacity after peer closure", async () => {
	const fixture = await server();
	fixture.server.on("connection", (socket) => {
		socket.on("message", (message) => socket.send(message.toString()));
	});
	const { host, onMessage, onClose } = setup(
		(endpoint) => endpoint === fixture.endpoint,
	);
	const result = await host.wit.connect(fixture.endpoint);
	if (result.tag !== "connected") throw new Error(JSON.stringify(result));
	expect(
		await host.wit.send(result.val, { tag: "text", val: "hello" }),
	).toEqual({ tag: "accepted" });
	await vi.waitFor(() =>
		expect(onMessage).toHaveBeenCalledWith(result.val, {
			tag: "text",
			val: "hello",
		}),
	);
	for (const client of fixture.server.clients) client.close(1000, "done");
	await vi.waitFor(() =>
		expect(onClose).toHaveBeenCalledWith(result.val, {
			code: 1000,
			reason: "done",
			clean: true,
		}),
	);
	await vi.waitFor(() => expect(host.occupied()).toBe(false));
});

it("denies an unverified endpoint before opening a connection", async () => {
	const fixture = await server();
	const connection = vi.fn();
	fixture.server.on("connection", connection);
	const { host } = setup(() => false);
	expect(await host.wit.connect(fixture.endpoint)).toEqual({
		tag: "rejected",
		val: "forbidden",
	});
	expect(connection).not.toHaveBeenCalled();
});

it("closes an established outbound socket when its host is retired", async () => {
	const fixture = await server();
	const connected = once(fixture.server, "connection");
	const { host } = setup(() => true);
	const result = await host.wit.connect(fixture.endpoint);
	expect(result.tag).toBe("connected");
	const [peer] = await connected;
	const closed = once(peer, "close");
	host.retire();
	await closed;
	await vi.waitFor(() => expect(host.occupied()).toBe(false));
});

it("retires the host if the peer exceeds its frame limit", async () => {
	const fixture = await server();
	fixture.server.on("connection", (socket) => socket.send("oversized"));
	const { host, onMessage } = setup(() => true, 4);
	await host.wit.connect(fixture.endpoint);
	await vi.waitFor(() => expect(host.isAvailable()).toBe(false));
	expect(onMessage).not.toHaveBeenCalled();
});

it("retires the host when a blocked guest lets the bounded event queue overflow", async () => {
	const fixture = await server();
	let unblock!: () => void;
	const blocked = new Promise<void>((resolve) => {
		unblock = resolve;
	});
	const { host, onMessage } = setup(
		() => true,
		100,
		() => blocked,
	);
	try {
		const result = await host.wit.connect(fixture.endpoint);
		expect(result.tag).toBe("connected");
		for (const client of fixture.server.clients) client.send("first");
		await vi.waitFor(() => expect(onMessage).toHaveBeenCalled());
		for (const client of fixture.server.clients) {
			for (let index = 0; index < 6; index++) client.send(`event-${index}`);
		}
		await vi.waitFor(() => expect(host.isAvailable()).toBe(false));
	} finally {
		unblock();
	}
});

it("drops a queued frame when the guest closes that connection", async () => {
	let notify: ((frame: { tag: "text"; val: string }) => void) | undefined;
	let unblock!: () => void;
	const blocked = new Promise<void>((resolve) => {
		unblock = resolve;
	});
	const host = createWebSocketWitHost({
		scope: "queue",
		allow: ["connect", "close"],
		limits: {
			connections: 2,
			topicsPerConnection: 1,
			frameBytes: 100,
			inFlight: 2,
			sendTimeoutMs: 1000,
		},
		outboundDriver: {
			verify: () => true,
			open: async (_endpoint, context) => {
				notify = context.message;
				return {
					kind: "connected",
					transport: {
						send: async () => "accepted",
						close: async () => "accepted",
					},
					bind: () => true,
				};
			},
		},
	});
	const onMessage = vi.fn(async () => {
		await blocked;
		return { tag: "handled" } as const;
	});
	bindRivetWebSocketComponent(
		host,
		{
			onOpen: async () => ({ tag: "handled" }),
			onMessage,
			onClose: async () => ({ tag: "handled" }),
		},
		{ inFlight: 2, timeoutMs: 1000 },
	);
	const result = await host.wit.connect("wss://example.test");
	if (result.tag !== "connected") throw new Error("connection not established");
	try {
		notify?.({ tag: "text", val: "first" });
		await vi.waitFor(() => expect(onMessage).toHaveBeenCalledTimes(1));
		notify?.({ tag: "text", val: "queued" });
		await host.wit.close(result.val, 1000, "done");
	} finally {
		unblock();
	}
	await vi.waitFor(() => expect(host.canReceive(result.val)).toBe(false));
	await new Promise((resolve) => setImmediate(resolve));
	expect(onMessage).toHaveBeenCalledTimes(1);
});
