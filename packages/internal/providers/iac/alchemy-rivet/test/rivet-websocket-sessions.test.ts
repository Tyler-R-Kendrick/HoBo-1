import type { WebSocket as RivetWebSocket } from "@alchemy.run/rivet";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import { createWebSocketWitHost } from "../../../../runtime/core/src/websocket-wit-host.js";
import {
	bindRivetWebSocketSessions,
	createRivetWebSocketSessions,
} from "../src/rivet-websocket-sessions.js";

const limits = {
	connections: 2,
	topicsPerConnection: 2,
	frameBytes: 100,
	inFlight: 2,
	sendTimeoutMs: 100,
};
function nativeSocket(fail = false) {
	const sent: (string | Uint8Array)[] = [];
	const closed: [number | undefined, string | undefined][] = [];
	const socket: RivetWebSocket = {
		tags: [],
		send: (frame) =>
			Effect.sync(() => {
				if (fail) throw new Error("native socket failed");
				sent.push(frame);
			}),
		close: (code, reason) =>
			Effect.sync(() => {
				closed.push([code, reason]);
			}),
		serializeAttachment: () => {},
		deserializeAttachment: () => null,
	};
	return { socket, sent, closed };
}

describe("Alchemy Rivet WebSocket session binding", () => {
	it("exposes native close to standalone session hosts", async () => {
		const sessions = createRivetWebSocketSessions(limits);
		const native = nativeSocket();
		const attached = sessions.bind("peer", native.socket);
		if (attached.kind !== "attached") throw new Error("bind failed");
		expect(await sessions.close(attached.connection, 1000, "done")).toBe(
			"unknown",
		);
		expect(native.closed).toEqual([[1000, "done"]]);
		expect(sessions.closed(native.socket)).toBe(true);
	});
	it("dispatches an authorized close through the Alchemy Rivet socket", async () => {
		const host = createWebSocketWitHost({
			scope: "activation",
			limits,
			allow: ["close"],
		});
		const sessions = bindRivetWebSocketSessions(host);
		const native = nativeSocket();
		const attached = sessions.bind("peer", native.socket);
		if (attached.kind !== "attached") throw new Error("bind failed");
		const peer = host.connectionRef(attached.connection);
		if (!peer) throw new Error("missing reference");
		expect(await host.wit.close(peer, 1000, "done")).toEqual({
			tag: "unknown",
		});
		expect(native.closed).toEqual([[1000, "done"]]);
		expect(sessions.closed(native.socket)).toBe(true);
	});
	it("routes the portable WIT host through a bound Rivet socket", async () => {
		const host = createWebSocketWitHost({
			scope: "activation",
			limits,
			allow: ["send", "subscribe", "broadcast"],
		});
		const sessions = bindRivetWebSocketSessions(host);
		const native = nativeSocket();
		const attached = sessions.bind("peer", native.socket);
		if (attached.kind !== "attached") throw new Error("bind failed");
		const peer = host.connectionRef(attached.connection);
		if (!peer) throw new Error("missing reference");
		expect(await host.wit.subscribe(peer, "room")).toEqual({
			tag: "committed",
		});
		expect(
			await host.wit.broadcast("room", { tag: "text", val: "hello" }),
		).toEqual({
			tag: "completed",
			val: [{ connection: peer, outcome: { tag: "unknown" } }],
		});
		expect(native.sent).toEqual(["hello"]);
		expect(sessions.closed(native.socket)).toBe(true);
		expect(await host.wit.send(peer, { tag: "text", val: "late" })).toEqual({
			tag: "rejected",
			val: "closed",
		});
	});
	it("rejects invalid and full admission before upgrade and releases failed upgrades", async () => {
		const sessions = createRivetWebSocketSessions({
			...limits,
			connections: 1,
		});
		expect((await Effect.runPromise(sessions.accept(""))).response.status).toBe(
			400,
		);
		await expect(Effect.runPromise(sessions.accept("one"))).rejects.toThrow();
		expect(sessions.bind("one", nativeSocket().socket).kind).toBe("attached");
		expect(
			(await Effect.runPromise(sessions.accept("one"))).response.status,
		).toBe(409);
		expect(
			(await Effect.runPromise(sessions.accept("two"))).response.status,
		).toBe(503);
	});
	it("binds native socket effects to scoped broadcasts and retires closed sockets", async () => {
		const sessions = createRivetWebSocketSessions(limits);
		const first = nativeSocket();
		const second = nativeSocket(true);
		const a = sessions.bind("a", first.socket);
		const b = sessions.bind("b", second.socket);
		if (a.kind !== "attached" || b.kind !== "attached")
			throw new Error("bind failed");
		expect(sessions.bind("other", first.socket)).toEqual({
			kind: "duplicate-socket",
		});
		expect(sessions.connectionFor(first.socket)).toBe(a.connection);
		expect(sessions.subscribe(a.connection, "room")).toBe("subscribed");
		expect(sessions.subscribe(b.connection, "room")).toBe("subscribed");
		expect(await sessions.broadcast("room", "hello")).toEqual({
			kind: "completed",
			outcomes: [
				{ connection: a.connection, outcome: "unknown" },
				{ connection: b.connection, outcome: "unknown" },
			],
		});
		expect(first.sent).toEqual(["hello"]);
		expect(sessions.closed(first.socket)).toBe(true);
		expect(sessions.closed(first.socket)).toBe(false);
		expect(sessions.connectionFor(first.socket)).toBeUndefined();
		expect(await sessions.send(a.connection, "after-close")).toBe("closed");
		const replacement = sessions.bind("a", nativeSocket().socket);
		expect(replacement.kind).toBe("attached");
		expect(await sessions.send(a.connection, "old")).toBe("closed");
	});
});
