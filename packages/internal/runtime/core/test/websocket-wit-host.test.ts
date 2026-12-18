import { describe, expect, it } from "vitest";
import { createWebSocketWitHost } from "../src/websocket-wit-host.js";

const limits = {
	connections: 2,
	topicsPerConnection: 2,
	frameBytes: 4,
	inFlight: 2,
	sendTimeoutMs: 100,
};
const accepted = { send: async () => "accepted" as const };
const unknown = { send: async () => "unknown" as const };
const options = {
	scope: "activation-1",
	limits,
	allow: ["connect", "close", "send", "subscribe", "broadcast"] as const,
};

describe("portable WebSocket WIT host", () => {
	it("closes only the granted current connection and preserves its close callback identity", async () => {
		const calls: [number, string][] = [];
		const host = createWebSocketWitHost(options);
		const attached = host.attach("peer", {
			...accepted,
			close: async (code, reason) => {
				calls.push([code, reason]);
				return "accepted";
			},
		});
		if (attached.kind !== "attached") throw new Error("attach failed");
		const peer = host.connectionRef(attached.connection);
		if (!peer) throw new Error("missing reference");
		expect(await host.wit.close(peer, 1005, "bad")).toEqual({
			tag: "rejected",
			val: "invalid-argument",
		});
		expect(calls).toEqual([]);
		expect(await host.wit.close(peer, 1000, "done")).toEqual({
			tag: "accepted",
		});
		expect(calls).toEqual([[1000, "done"]]);
		expect(host.isClosing(attached.connection)).toBe(true);
		expect(host.isCurrent(peer)).toBe(true);
		expect(await host.wit.send(peer, { tag: "text", val: "late" })).toEqual({
			tag: "rejected",
			val: "closed",
		});
		expect(await host.wit.close(peer, 1000, "again")).toEqual({
			tag: "rejected",
			val: "closed",
		});
		expect(host.detach(attached.connection)).toBe(true);
		expect(host.isCurrent(peer)).toBe(false);
	});

	it("reports a timed-out close as unknown and retains its occupied capacity", async () => {
		let finish: (() => void) | undefined;
		const host = createWebSocketWitHost({
			...options,
			limits: { ...limits, sendTimeoutMs: 5 },
		});
		const attached = host.attach("peer", {
			...accepted,
			close: () =>
				new Promise<"accepted">((resolve) => {
					finish = () => resolve("accepted");
				}),
		});
		if (attached.kind !== "attached") throw new Error("attach failed");
		const peer = host.connectionRef(attached.connection);
		if (!peer) throw new Error("missing reference");
		expect(await host.wit.close(peer, 1000, "")).toEqual({ tag: "unknown" });
		expect(host.isClosing(attached.connection)).toBe(true);
		expect(host.detach(attached.connection)).toBe(true);
		expect(host.occupied()).toBe(true);
		finish?.();
	});

	it("rejects an ungranted or oversized close before invoking the transport", async () => {
		let calls = 0;
		const makeTransport = () => ({
			...accepted,
			close: async () => {
				calls++;
				return "accepted" as const;
			},
		});
		const denied = createWebSocketWitHost({ ...options, allow: ["send"] });
		const deniedConnection = denied.attach("peer", makeTransport());
		if (deniedConnection.kind !== "attached") throw new Error("attach failed");
		const deniedPeer = denied.connectionRef(deniedConnection.connection);
		if (!deniedPeer) throw new Error("missing reference");
		expect(await denied.wit.close(deniedPeer, 1000, "")).toEqual({
			tag: "rejected",
			val: "forbidden",
		});
		const allowed = createWebSocketWitHost(options);
		const connection = allowed.attach("peer", makeTransport());
		if (connection.kind !== "attached") throw new Error("attach failed");
		const peer = allowed.connectionRef(connection.connection);
		if (!peer) throw new Error("missing reference");
		expect(await allowed.wit.close(peer, 1000, "x".repeat(124))).toEqual({
			tag: "rejected",
			val: "invalid-argument",
		});
		expect(calls).toBe(0);
	});

	it("preserves unknown when the dispatched close effect fails", async () => {
		const host = createWebSocketWitHost(options);
		const connection = host.attach("peer", {
			...accepted,
			close: async () => {
				throw new Error("unknown close outcome");
			},
		});
		if (connection.kind !== "attached") throw new Error("attach failed");
		const peer = host.connectionRef(connection.connection);
		if (!peer) throw new Error("missing reference");
		expect(await host.wit.close(peer, 1000, "")).toEqual({ tag: "unknown" });
		expect(host.isClosing(connection.connection)).toBe(true);
		expect(await host.wit.close(peer, 1000, "")).toEqual({
			tag: "rejected",
			val: "closed",
		});
	});

	it("rejects a close before dispatch when the operation limit is full", async () => {
		let finish!: () => void;
		let closes = 0;
		const pending = new Promise<"accepted">((resolve) => {
			finish = () => resolve("accepted");
		});
		const host = createWebSocketWitHost({
			...options,
			limits: { ...limits, inFlight: 1 },
		});
		const connection = host.attach("peer", {
			send: () => pending,
			close: async () => {
				closes++;
				return "accepted";
			},
		});
		if (connection.kind !== "attached") throw new Error("attach failed");
		const peer = host.connectionRef(connection.connection);
		if (!peer) throw new Error("missing reference");
		const sending = host.wit.send(peer, { tag: "text", val: "ok" });
		expect(await host.wit.close(peer, 1000, "")).toEqual({
			tag: "rejected",
			val: "capacity-exceeded",
		});
		expect(closes).toBe(0);
		expect(host.isClosing(connection.connection)).toBe(false);
		finish();
		expect(await sending).toEqual({ tag: "accepted" });
	});
	it("does not reuse a generation after an abandoned admission", () => {
		const host = createWebSocketWitHost(options);
		const reservation = host.reserve("peer");
		if (reservation.kind !== "reserved") throw new Error("reservation failed");
		expect(host.release(reservation.reservation)).toBe(true);
		const attached = host.attach("peer", accepted);
		if (attached.kind !== "attached") throw new Error("attach failed");
		expect(host.connectionRef(attached.connection)?.generation).toBe(2n);
	});
	it("pins its scope, limits and operation grants", async () => {
		const mutable = {
			scope: "activation",
			limits: { ...limits },
			allow: ["send"] as ("send" | "broadcast")[],
		};
		const host = createWebSocketWitHost(mutable);
		mutable.scope = "replacement";
		mutable.limits.frameBytes = 100;
		mutable.allow.push("broadcast");
		const attached = host.attach("peer", accepted);
		if (attached.kind !== "attached") throw new Error("attach failed");
		const peer = host.connectionRef(attached.connection);
		if (!peer) throw new Error("missing reference");
		expect(peer.scope).toBe("activation");
		expect(await host.wit.send(peer, { tag: "text", val: "12345" })).toEqual({
			tag: "rejected",
			val: "invalid-argument",
		});
		expect(
			await host.wit.broadcast("room", { tag: "text", val: "ok" }),
		).toEqual({ tag: "rejected", val: "forbidden" });
	});
	it("rejects stale generations and foreign activation scopes", async () => {
		const host = createWebSocketWitHost(options);
		const first = host.attach("peer", accepted);
		if (first.kind !== "attached") throw new Error("attach failed");
		const old = host.connectionRef(first.connection);
		if (!old) throw new Error("missing reference");
		expect(await host.wit.send(old, { tag: "text", val: "ok" })).toEqual({
			tag: "accepted",
		});
		expect(host.detach(first.connection)).toBe(true);
		const second = host.attach("peer", accepted);
		if (second.kind !== "attached") throw new Error("replacement failed");
		const current = host.connectionRef(second.connection);
		if (!current) throw new Error("missing replacement reference");
		expect(current.generation).toBeGreaterThan(old.generation);
		expect(await host.wit.send(old, { tag: "text", val: "ok" })).toEqual({
			tag: "rejected",
			val: "closed",
		});
		expect(
			await host.wit.send(
				{ ...current, scope: "other" },
				{ tag: "text", val: "ok" },
			),
		).toEqual({ tag: "rejected", val: "closed" });
		expect(await host.wit.send(current, { tag: "text", val: "ok" })).toEqual({
			tag: "accepted",
		});
	});
	it("reports unsupported operations and enforces declared capabilities", async () => {
		const host = createWebSocketWitHost({
			...options,
			allow: ["connect", "close"],
		});
		const attached = host.attach("peer", accepted);
		if (attached.kind !== "attached") throw new Error("attach failed");
		const peer = host.connectionRef(attached.connection);
		if (!peer) throw new Error("missing reference");
		expect(await host.wit.connect("wss://example.invalid")).toEqual({
			tag: "rejected",
			val: "unsupported",
		});
		expect(await host.wit.close(peer, 1000, "done")).toEqual({
			tag: "rejected",
			val: "unsupported",
		});
		expect(await host.wit.send(peer, { tag: "text", val: "ok" })).toEqual({
			tag: "rejected",
			val: "forbidden",
		});
		expect(await host.wit.subscribe(peer, "room")).toEqual({
			tag: "rejected",
			val: "forbidden",
		});
		expect(
			await host.wit.broadcast("room", { tag: "text", val: "ok" }),
		).toEqual({ tag: "rejected", val: "forbidden" });
	});
	it("returns per-recipient outcomes and rejects oversized frames even with no recipients", async () => {
		const host = createWebSocketWitHost(options);
		const a = host.attach("a", accepted);
		const b = host.attach("b", unknown);
		if (a.kind !== "attached" || b.kind !== "attached")
			throw new Error("attach failed");
		const ar = host.connectionRef(a.connection);
		const br = host.connectionRef(b.connection);
		if (!ar || !br) throw new Error("missing references");
		expect(await host.wit.subscribe(ar, "room")).toEqual({ tag: "committed" });
		expect(await host.wit.subscribe(br, "room")).toEqual({ tag: "committed" });
		expect(
			await host.wit.broadcast("room", { tag: "text", val: "hi" }),
		).toEqual({
			tag: "completed",
			val: [
				{ connection: ar, outcome: { tag: "accepted" } },
				{ connection: br, outcome: { tag: "unknown" } },
			],
		});
		expect(
			await host.wit.broadcast("empty", { tag: "text", val: "😀a" }),
		).toEqual({ tag: "rejected", val: "invalid-argument" });
		expect(await host.wit.unsubscribe(ar, "room")).toEqual({
			tag: "committed",
		});
		expect(
			await host.wit.broadcast("room", {
				tag: "binary",
				val: new Uint8Array([1]),
			}),
		).toEqual({
			tag: "completed",
			val: [{ connection: br, outcome: { tag: "unknown" } }],
		});
	});
	it("retains a selected recipient's reference if it closes while the transport is pending", async () => {
		const host = createWebSocketWitHost(options);
		let finish: () => void = () => {};
		const attached = host.attach("peer", {
			send: () =>
				new Promise<"accepted">((resolve) => {
					finish = () => resolve("accepted");
				}),
		});
		if (attached.kind !== "attached") throw new Error("attach failed");
		const peer = host.connectionRef(attached.connection);
		if (!peer) throw new Error("missing reference");
		await host.wit.subscribe(peer, "room");
		const pending = host.wit.broadcast("room", { tag: "text", val: "hi" });
		await Promise.resolve();
		expect(host.detach(attached.connection)).toBe(true);
		finish();
		expect(await pending).toEqual({
			tag: "completed",
			val: [{ connection: peer, outcome: { tag: "accepted" } }],
		});
	});
});
