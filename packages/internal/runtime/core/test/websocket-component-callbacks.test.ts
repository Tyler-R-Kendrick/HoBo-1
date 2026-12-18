import { afterEach, describe, expect, it, vi } from "vitest";
import { createWebSocketComponentCallbacks } from "../src/websocket-component-callbacks.js";
import { createWebSocketWitHost } from "../src/websocket-wit-host.js";

const limits = {
	connections: 2,
	topicsPerConnection: 2,
	frameBytes: 4,
	inFlight: 2,
	sendTimeoutMs: 50,
};
const makeHost = () =>
	createWebSocketWitHost({
		scope: "activation",
		limits,
		allow: ["accept", "send", "subscribe"],
	});
function peerFor(host: ReturnType<typeof makeHost>) {
	const attached = host.attach("peer", { send: async () => "accepted" });
	if (attached.kind !== "attached") throw new Error("attach failed");
	const peer = host.connectionRef(attached.connection);
	if (!peer) throw new Error("missing reference");
	return { connection: attached.connection, peer };
}
const handler = () => ({
	onOpen: vi.fn(async () => ({ tag: "handled" as const })),
	onMessage: vi.fn(async (_peer, _message) => ({ tag: "handled" as const })),
	onClose: vi.fn(async () => ({ tag: "handled" as const })),
});
afterEach(() => vi.useRealTimers());
describe("WebSocket component callbacks", () => {
	it("rejects an incomplete guest handler", () => {
		const incomplete = handler();
		Reflect.set(incomplete, "onClose", undefined);
		expect(() =>
			createWebSocketComponentCallbacks(makeHost(), incomplete, {
				inFlight: 1,
				timeoutMs: 50,
			}),
		).toThrow("Invalid WebSocket component handler");
	});
	it("dispatches bounded callbacks and copies incoming binary frames", async () => {
		const host = makeHost();
		const { peer } = peerFor(host);
		const callbacks = handler();
		const dispatch = createWebSocketComponentCallbacks(host, callbacks, {
			inFlight: 2,
			timeoutMs: 50,
		});
		expect(await dispatch.onOpen(peer, { path: "/" })).toEqual({
			tag: "handled",
		});
		const bytes = new Uint8Array([1, 2]);
		const pending = dispatch.onMessage(peer, { tag: "binary", val: bytes });
		bytes[0] = 9;
		expect(await pending).toEqual({ tag: "handled" });
		expect(callbacks.onMessage).toHaveBeenCalledWith(peer, {
			tag: "binary",
			val: new Uint8Array([1, 2]),
		});
		expect(
			await dispatch.onClose(peer, { code: 1000, reason: "done", clean: true }),
		).toEqual({ tag: "handled" });
	});
	it("captures callback functions and event values before asynchronous dispatch", async () => {
		const host = makeHost();
		const { peer } = peerFor(host);
		const callbacks = handler();
		const original = callbacks.onOpen;
		const dispatch = createWebSocketComponentCallbacks(host, callbacks, {
			inFlight: 1,
			timeoutMs: 50,
		});
		Reflect.set(callbacks, "onOpen", async () => ({ tag: "unknown" }));
		const reference = { ...peer };
		const metadata = { path: "/one" };
		const pending = dispatch.onOpen(reference, metadata);
		reference.generation += 1n;
		metadata.path = "/other";
		expect(await pending).toEqual({ tag: "handled" });
		expect(original).toHaveBeenCalledWith(peer, { path: "/one" });
	});
	it("rejects missing grants, oversized frames and stale peers without invoking the guest", async () => {
		const host = createWebSocketWitHost({
			scope: "activation",
			limits,
			allow: ["send"],
		});
		const { peer } = peerFor(host);
		const callbacks = handler();
		const dispatch = createWebSocketComponentCallbacks(host, callbacks, {
			inFlight: 1,
			timeoutMs: 50,
		});
		expect(await dispatch.onOpen(peer, { path: "/" })).toEqual({
			tag: "rejected",
			val: "forbidden",
		});
		expect(await dispatch.onMessage(peer, { tag: "text", val: "😀a" })).toEqual(
			{ tag: "rejected", val: "invalid-argument" },
		);
		expect(callbacks.onOpen).not.toHaveBeenCalled();
		expect(callbacks.onMessage).not.toHaveBeenCalled();
	});
	it("retires the host on an uncertain callback and rejects later operations", async () => {
		vi.useFakeTimers();
		const host = makeHost();
		const { peer } = peerFor(host);
		let finish: () => void = () => {};
		const callbacks = {
			...handler(),
			onMessage: () =>
				new Promise<{ tag: "handled" }>((resolve) => {
					finish = () => resolve({ tag: "handled" });
				}),
		};
		const dispatch = createWebSocketComponentCallbacks(host, callbacks, {
			inFlight: 1,
			timeoutMs: 50,
		});
		const pending = dispatch.onMessage(peer, { tag: "text", val: "hi" });
		await Promise.resolve();
		expect(await dispatch.onMessage(peer, { tag: "text", val: "hi" })).toEqual({
			tag: "rejected",
			val: "capacity-exceeded",
		});
		await vi.advanceTimersByTimeAsync(50);
		expect(await pending).toEqual({ tag: "unknown" });
		expect(await host.wit.send(peer, { tag: "text", val: "hi" })).toEqual({
			tag: "rejected",
			val: "unavailable",
		});
		expect(host.reserve("new")).toEqual({ kind: "unavailable" });
		finish();
	});
	it("does not dispatch a callback after its connection is detached", async () => {
		const host = makeHost();
		const { connection, peer } = peerFor(host);
		const callbacks = handler();
		const dispatch = createWebSocketComponentCallbacks(host, callbacks, {
			inFlight: 1,
			timeoutMs: 50,
		});
		const pending = dispatch.onMessage(peer, { tag: "text", val: "hi" });
		host.detach(connection);
		expect(await pending).toEqual({ tag: "rejected", val: "closed" });
		expect(callbacks.onMessage).not.toHaveBeenCalled();
	});
	it("reports a thrown callback as unknown and retires the host", async () => {
		const host = makeHost();
		const { peer } = peerFor(host);
		const callbacks = {
			...handler(),
			onMessage: async () => {
				throw new Error("guest failed");
			},
		};
		const dispatch = createWebSocketComponentCallbacks(host, callbacks, {
			inFlight: 1,
			timeoutMs: 50,
		});
		expect(await dispatch.onMessage(peer, { tag: "text", val: "hi" })).toEqual({
			tag: "unknown",
		});
		expect(await dispatch.onOpen(peer, { path: "/" })).toEqual({
			tag: "rejected",
			val: "unavailable",
		});
	});
	it("releases a pending admission if the host retires", () => {
		const host = makeHost();
		const reservation = host.reserve("pending");
		if (reservation.kind !== "reserved") throw new Error("reservation failed");
		host.retire();
		expect(
			host.activate(reservation.reservation, { send: async () => "unknown" }),
		).toEqual({ kind: "invalid-reservation" });
		expect(host.occupied()).toBe(false);
	});
});
