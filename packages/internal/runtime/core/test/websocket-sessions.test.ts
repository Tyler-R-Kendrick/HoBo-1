import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createWebSocketSessions,
	type WebSocketConnection,
	type WebSocketTransport,
} from "../src/websocket-sessions.js";

const limits = {
	connections: 2,
	topicsPerConnection: 1,
	frameBytes: 4,
	inFlight: 2,
	sendTimeoutMs: 50,
};
const transport = () => ({
	send: vi.fn(async (_frame: string | Uint8Array) => "accepted" as const),
});
function attach(
	hub: ReturnType<typeof createWebSocketSessions>,
	id: string,
	socket: WebSocketTransport = transport(),
): WebSocketConnection {
	const result = hub.attach(id, socket);
	if (result.kind !== "attached")
		throw new Error(`attach failed: ${result.kind}`);
	return result.connection;
}
afterEach(() => vi.useRealTimers());
describe("bounded WebSocket sessions", () => {
	it("counts reservations against capacity and rejects stale reservation handles", () => {
		const hub = createWebSocketSessions({ ...limits, connections: 1 });
		const first = hub.reserve("one");
		if (first.kind !== "reserved") throw new Error("reservation failed");
		expect(hub.reserve("one")).toEqual({ kind: "duplicate-id" });
		expect(hub.reserve("two")).toEqual({ kind: "capacity-exceeded" });
		expect(hub.release(first.reservation)).toBe(true);
		const replacement = hub.reserve("one");
		if (replacement.kind !== "reserved") throw new Error("replacement failed");
		expect(hub.release(first.reservation)).toBe(false);
		expect(hub.activate(first.reservation, transport())).toEqual({
			kind: "invalid-reservation",
		});
		const attached = hub.activate(replacement.reservation, transport());
		expect(attached.kind).toBe("attached");
		expect(hub.release(replacement.reservation)).toBe(false);
		expect(hub.reserve("two")).toEqual({ kind: "capacity-exceeded" });
	});
	it("rejects zero, fractional and out-of-range limits", () => {
		for (const invalid of [
			{ connections: 0 },
			{ topicsPerConnection: 257 },
			{ frameBytes: 1.5 },
			{ inFlight: 10_001 },
			{ sendTimeoutMs: Number.POSITIVE_INFINITY },
		])
			expect(() => createWebSocketSessions({ ...limits, ...invalid })).toThrow(
				"Invalid WebSocket session limits",
			);
	});
	it("enforces connection and topic bounds and invalidates stale handles", () => {
		const hub = createWebSocketSessions(limits);
		const first = attach(hub, "one");
		expect(hub.attach("one", transport())).toEqual({ kind: "duplicate-id" });
		const second = attach(hub, "two");
		expect(hub.attach("three", transport())).toEqual({
			kind: "capacity-exceeded",
		});
		expect(hub.subscribe(first, "room")).toBe("subscribed");
		expect(hub.subscribe(first, "room")).toBe("subscribed");
		expect(hub.subscribe(first, "other")).toBe("capacity-exceeded");
		expect(hub.unsubscribe(first, "room")).toBe("unsubscribed");
		expect(hub.unsubscribe(first, "room")).toBe("unsubscribed");
		expect(hub.subscribe(first, "other")).toBe("subscribed");
		expect(hub.subscribe(second, "")).toBe("invalid-topic");
		expect(hub.detach(first)).toBe(true);
		const replacement = attach(hub, "one");
		expect(hub.detach(first)).toBe(false);
		expect(hub.subscribe(first, "room")).toBe("closed");
		expect(hub.subscribe(replacement, "room")).toBe("subscribed");
	});
	it("captures limits at construction and measures UTF-8 frame bytes", async () => {
		const mutable = { ...limits };
		const hub = createWebSocketSessions(mutable);
		mutable.frameBytes = 100;
		const socket = transport();
		const connection = attach(hub, "one", socket);
		expect(await hub.send(connection, "😀a")).toBe("invalid-frame");
		expect(await hub.send(connection, "😀")).toBe("accepted");
		expect(socket.send).toHaveBeenCalledWith("😀");
	});
	it("broadcasts to the subscription snapshot and reports each transport result", async () => {
		const hub = createWebSocketSessions(limits);
		const firstSocket = transport();
		const secondSocket = {
			send: vi.fn(async () => {
				throw new Error("socket closed");
			}),
		};
		const first = attach(hub, "one", firstSocket);
		const second = attach(hub, "two", secondSocket);
		hub.subscribe(first, "room");
		hub.subscribe(second, "room");
		expect(await hub.broadcast("room", "hi")).toEqual({
			kind: "completed",
			outcomes: [
				{ connection: first, outcome: "accepted" },
				{ connection: second, outcome: "unknown" },
			],
		});
		expect(await hub.broadcast("missing", "hi")).toEqual({
			kind: "completed",
			outcomes: [],
		});
		expect(await hub.broadcast("", "hi")).toEqual({ kind: "invalid-topic" });
	});
	it("copies binary frames before dispatch", async () => {
		const hub = createWebSocketSessions(limits);
		const socket = transport();
		const connection = attach(hub, "one", socket);
		const bytes = new Uint8Array([1, 2]);
		const pending = hub.send(connection, bytes);
		bytes[0] = 9;
		expect(await pending).toBe("accepted");
		expect(socket.send).toHaveBeenCalledWith(new Uint8Array([1, 2]));
	});
	it("preserves unknown transport results without claiming acceptance", async () => {
		const hub = createWebSocketSessions(limits);
		const connection = attach(hub, "one", { send: async () => "unknown" });
		expect(await hub.send(connection, "hi")).toBe("unknown");
	});
	it("reports timeouts as unknown and bounds unresolved transport work", async () => {
		vi.useFakeTimers();
		const hub = createWebSocketSessions({ ...limits, inFlight: 1 });
		let finish: () => void = () => {};
		const socket = {
			send: vi.fn(
				() =>
					new Promise<"accepted">((resolve) => {
						finish = () => resolve("accepted");
					}),
			),
		};
		const connection = attach(hub, "one", socket);
		const pending = hub.send(connection, "hi");
		await Promise.resolve();
		expect(await hub.send(connection, "hi")).toBe("capacity-exceeded");
		await vi.advanceTimersByTimeAsync(50);
		expect(await pending).toBe("unknown");
		expect(await hub.send(connection, "hi")).toBe("capacity-exceeded");
		finish();
		await vi.advanceTimersByTimeAsync(0);
		const next = hub.send(connection, "hi");
		await Promise.resolve();
		finish();
		expect(await next).toBe("accepted");
	});
	it("does not dispatch a frame after the connection is detached", async () => {
		const hub = createWebSocketSessions(limits);
		const socket = transport();
		const connection = attach(hub, "one", socket);
		const pending = hub.send(connection, "hi");
		hub.detach(connection);
		expect(await pending).toBe("closed");
		expect(socket.send).not.toHaveBeenCalled();
	});
});
