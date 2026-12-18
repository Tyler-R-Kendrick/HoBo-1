import { describe, expect, it, vi } from "vitest";
import {
	createWebSocketConnectBoundary,
	type WebSocketConnectClose,
	type WebSocketConnectDriver,
} from "../src/websocket-connect.js";
import { createWebSocketWitHost } from "../src/websocket-wit-host.js";

const limits = {
	connections: 1,
	topicsPerConnection: 1,
	frameBytes: 100,
	inFlight: 1,
	sendTimeoutMs: 100,
};
const transport = () => ({
	send: async () => "accepted" as const,
	close: vi.fn(async () => "unknown" as const),
});
function boundary(driver: WebSocketConnectDriver, timeoutMs = 100) {
	const host = createWebSocketWitHost({
		scope: "test",
		limits,
		allow: ["connect"],
	});
	const onClosed = vi.fn(
		(
			_peer: Parameters<typeof host.wit.close>[0],
			_metadata: WebSocketConnectClose,
			release: () => void,
		) => release(),
	);
	const onMessage = vi.fn();
	return {
		host,
		onClosed,
		connector: createWebSocketConnectBoundary({
			host,
			driver,
			maxInFlight: 1,
			timeoutMs,
			onClosed,
			onMessage,
		}),
	};
}

describe("bounded WebSocket connection attempts", () => {
	it("denies unavailable, invalid and unverified endpoints before opening", async () => {
		const open = vi.fn(async () => ({ kind: "unknown" }) as const);
		const { host, connector } = boundary({ verify: () => false, open });
		expect(await connector.connect("")).toEqual({
			tag: "rejected",
			val: "invalid-argument",
		});
		expect(await connector.connect("wss://example.test")).toEqual({
			tag: "rejected",
			val: "forbidden",
		});
		expect(open).not.toHaveBeenCalled();
		host.retire();
		expect(await connector.connect("wss://example.test")).toEqual({
			tag: "rejected",
			val: "unavailable",
		});
	});

	it("issues a scoped generation only after the driver binds the opened transport", async () => {
		let closed: ((metadata: WebSocketConnectClose) => void) | undefined;
		const bind = vi.fn(() => true);
		const native = transport();
		const { host, connector, onClosed } = boundary({
			verify: () => true,
			open: async (_endpoint, context) => {
				closed = context.closed;
				return { kind: "connected", transport: native, bind };
			},
		});
		const result = await connector.connect("wss://example.test");
		expect(result.tag).toBe("connected");
		if (result.tag !== "connected")
			throw new Error("connection not established");
		expect(result.val.scope).toBe("test");
		expect(bind).toHaveBeenCalledWith(result.val);
		expect(host.isCurrent(result.val)).toBe(true);
		const metadata = { code: 1000, reason: "done", clean: true };
		closed?.(metadata);
		closed?.(metadata);
		expect(onClosed).toHaveBeenCalledTimes(1);
		expect(onClosed).toHaveBeenCalledWith(
			result.val,
			metadata,
			expect.any(Function),
		);
		expect(host.isCurrent(result.val)).toBe(false);
	});

	it("holds capacity after timeout and closes a late connection without binding it", async () => {
		type DriverOutcome = Awaited<ReturnType<WebSocketConnectDriver["open"]>>;
		let finish!: (value: DriverOutcome) => void;
		let closed: ((metadata: WebSocketConnectClose) => void) | undefined;
		const pending = new Promise<DriverOutcome>((resolve) => {
			finish = resolve;
		});
		const bind = vi.fn(() => true);
		const native = transport();
		const { host, connector } = boundary(
			{
				verify: () => true,
				open: async (_endpoint, context) => {
					closed = context.closed;
					return pending;
				},
			},
			5,
		);
		expect(await connector.connect("wss://example.test")).toEqual({
			tag: "unknown",
		});
		expect(await connector.connect("wss://example.test")).toEqual({
			tag: "rejected",
			val: "capacity-exceeded",
		});
		finish({ kind: "connected", transport: native, bind });
		await vi.waitFor(() => expect(native.close).toHaveBeenCalledOnce());
		expect(bind).not.toHaveBeenCalled();
		expect(host.occupied()).toBe(true);
		closed?.({ code: 1000, reason: "", clean: false });
		expect(host.occupied()).toBe(false);
	});

	it("never issues a handle when the binding cannot be established", async () => {
		const native = transport();
		const { host, connector } = boundary({
			verify: () => true,
			open: async () => ({
				kind: "connected",
				transport: native,
				bind: () => false,
			}),
		});
		expect(await connector.connect("wss://example.test")).toEqual({
			tag: "unknown",
		});
		expect(native.close).toHaveBeenCalledOnce();
		expect(host.isAvailable()).toBe(false);
	});

	it("does not dispatch work when endpoint verification throws", async () => {
		const open = vi.fn(async () => ({ kind: "unknown" }) as const);
		const { connector } = boundary({
			verify: () => {
				throw new Error("unavailable");
			},
			open,
		});
		expect(await connector.connect("wss://example.test")).toEqual({
			tag: "rejected",
			val: "unavailable",
		});
		expect(open).not.toHaveBeenCalled();
	});

	it("rechecks authorization before dispatch and releases the reservation on revocation", async () => {
		const verify = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
		const open = vi.fn(async () => ({ kind: "unknown" }) as const);
		const { connector, host } = boundary({ verify, open });
		expect(await connector.connect("wss://example.test")).toEqual({
			tag: "rejected",
			val: "forbidden",
		});
		expect(open).not.toHaveBeenCalled();
		expect(host.occupied()).toBe(false);
	});

	it.each([3, 4])(
		"cleans up a connection if authorization is revoked at fence %i",
		async (fence) => {
			let calls = 0;
			let closed: ((metadata: WebSocketConnectClose) => void) | undefined;
			const native = transport();
			const { connector, host } = boundary({
				verify: () => ++calls < fence,
				open: async (_endpoint, context) => {
					closed = context.closed;
					return { kind: "connected", transport: native, bind: () => true };
				},
			});
			expect(await connector.connect("wss://example.test")).toEqual({
				tag: "unknown",
			});
			expect(native.close).toHaveBeenCalledOnce();
			expect(host.occupied()).toBe(true);
			closed?.({ code: 1006, reason: "", clean: false });
			expect(host.occupied()).toBe(false);
		},
	);

	it("fences a driver that delivers a message before its peer is bound", async () => {
		type DriverOutcome = Awaited<ReturnType<WebSocketConnectDriver["open"]>>;
		let finish!: (value: DriverOutcome) => void;
		let closed: ((metadata: WebSocketConnectClose) => void) | undefined;
		const pending = new Promise<DriverOutcome>((resolve) => {
			finish = resolve;
		});
		const native = transport();
		const bind = vi.fn(() => true);
		const { connector, host } = boundary({
			verify: () => true,
			open: async (_endpoint, context) => {
				closed = context.closed;
				context.message({ tag: "text", val: "too early" });
				return pending;
			},
		});
		expect(await connector.connect("wss://example.test")).toEqual({
			tag: "unknown",
		});
		expect(host.isAvailable()).toBe(false);
		finish({ kind: "connected", transport: native, bind });
		await vi.waitFor(() => expect(native.close).toHaveBeenCalledOnce());
		expect(bind).not.toHaveBeenCalled();
		closed?.({ code: 1006, reason: "", clean: false });
	});

	it("does not start a second attempt while an unobserved attempt is in flight", async () => {
		let closed: ((metadata: WebSocketConnectClose) => void) | undefined;
		const { connector } = boundary({
			verify: () => true,
			open: async (_endpoint, context) => {
				closed = context.closed;
				return { kind: "unknown" };
			},
		});
		expect(await connector.connect("wss://example.test")).toEqual({
			tag: "unknown",
		});
		expect(await connector.connect("wss://example.test")).toEqual({
			tag: "rejected",
			val: "capacity-exceeded",
		});
		closed?.({ code: 1006, reason: "", clean: false });
	});

	it("routes granted WIT connections and events through bound listeners", async () => {
		let context: Parameters<WebSocketConnectDriver["open"]>[1] | undefined;
		const host = createWebSocketWitHost({
			scope: "host",
			limits,
			allow: ["connect"],
			outboundDriver: {
				verify: () => true,
				open: async (_endpoint, request) => {
					context = request;
					return {
						kind: "connected",
						transport: transport(),
						bind: () => true,
					};
				},
			},
		});
		expect(await host.wit.connect("wss://example.test")).toEqual({
			tag: "rejected",
			val: "unavailable",
		});
		const message = vi.fn();
		const closed = vi.fn(
			(
				_peer: Parameters<typeof host.wit.close>[0],
				_metadata: WebSocketConnectClose,
				release: () => void,
			) => release(),
		);
		expect(host.bindOutboundListeners({ message, closed })).toBe(true);
		const result = await host.wit.connect("wss://example.test");
		if (result.tag !== "connected")
			throw new Error("connection not established");
		context?.message({ tag: "text", val: "hello" });
		expect(message).toHaveBeenCalledWith(result.val, {
			tag: "text",
			val: "hello",
		});
		context?.closed({ code: 1000, reason: "done", clean: true });
		expect(closed).toHaveBeenCalledTimes(1);
		expect(host.isCurrent(result.val)).toBe(false);
	});

	it("retires the driver once when an established connection reports failure", async () => {
		let fail: (() => void) | undefined;
		const retire = vi.fn();
		const host = createWebSocketWitHost({
			scope: "host",
			limits,
			allow: ["connect"],
			outboundDriver: {
				verify: () => true,
				retire,
				open: async (_endpoint, context) => {
					fail = context.failed;
					return {
						kind: "connected",
						transport: transport(),
						bind: () => true,
					};
				},
			},
		});
		expect(
			host.bindOutboundListeners({
				message: () => {},
				closed: (_peer, _metadata, release) => release(),
			}),
		).toBe(true);
		expect((await host.wit.connect("wss://example.test")).tag).toBe(
			"connected",
		);
		fail?.();
		host.retire();
		expect(retire).toHaveBeenCalledOnce();
		expect(host.isAvailable()).toBe(false);
	});

	it("does not deliver new frames after a local close has started", async () => {
		let context: Parameters<WebSocketConnectDriver["open"]>[1] | undefined;
		const host = createWebSocketWitHost({
			scope: "host",
			limits,
			allow: ["connect", "close"],
			outboundDriver: {
				verify: () => true,
				open: async (_endpoint, request) => {
					context = request;
					return {
						kind: "connected",
						transport: transport(),
						bind: () => true,
					};
				},
			},
		});
		const message = vi.fn();
		expect(
			host.bindOutboundListeners({
				message,
				closed: (_peer, _metadata, release) => release(),
			}),
		).toBe(true);
		const result = await host.wit.connect("wss://example.test");
		if (result.tag !== "connected")
			throw new Error("connection not established");
		await host.wit.close(result.val, 1000, "done");
		context?.message({ tag: "text", val: "late" });
		expect(message).not.toHaveBeenCalled();
		context?.closed({ code: 1000, reason: "done", clean: true });
	});
});
