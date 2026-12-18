import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { WebSocket } from "@alchemy.run/rivet";
import { createWebSocketComponentCallbacks } from "@hobo/runtime-core/websocket-component-callbacks";
import { createWebSocketWitHost } from "@hobo/runtime-core/websocket-wit-host";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vitest";
import {
	bindRivetWebSocketCallbacks,
	bindRivetWebSocketComponent,
} from "../src/rivet-websocket-component.js";

const require = createRequire(import.meta.url);
const rivetRoot = dirname(require.resolve("@alchemy.run/rivet/package.json"));
const { PendingWebSocket } = await import(
	pathToFileURL(join(rivetRoot, "lib/internal/Sockets.js")).href
);

function socket(): WebSocket {
	return {
		tags: [],
		send: () => Effect.void,
		close: () => Effect.void,
		serializeAttachment: () => {},
		deserializeAttachment: () => null,
	};
}

it("dispatches one close callback, fences late messages, and releases admission", async () => {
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
	const first = socket();
	const next = socket();
	let entered!: () => void;
	const enteredClose = new Promise<void>((resolve) => {
		entered = resolve;
	});
	let finish!: () => void;
	const closePending = new Promise<void>((resolve) => {
		finish = resolve;
	});
	const onClose = vi.fn(async () => {
		entered();
		await closePending;
		return { tag: "handled" } as const;
	});
	const component = bindRivetWebSocketComponent(
		host,
		{
			onOpen: async () => ({ tag: "handled" }),
			onMessage: async () => ({ tag: "handled" }),
			onClose,
		},
		{ inFlight: 2, timeoutMs: 1000 },
	);
	const accept = (id: string, native: WebSocket) =>
		Effect.runPromise(
			component.accept(id, { path: "/" }).pipe(
				Effect.provideService(PendingWebSocket, {
					accept: () => Effect.succeed(native),
				}),
			),
		);
	const accepted = await accept("first", first);
	expect(accepted.admission.result.kind).toBe("attached");
	expect(accepted.callback).toEqual({ tag: "handled" });
	const closing = Effect.runPromise(
		component.close(first, { code: 1000, reason: "", clean: true }),
	);
	await enteredClose;
	expect(await Effect.runPromise(component.message(first, "late"))).toEqual({
		tag: "rejected",
		val: "closed",
	});
	expect(
		await Effect.runPromise(
			component.close(first, { code: 1000, reason: "", clean: true }),
		),
	).toEqual({ tag: "rejected", val: "closed" });
	expect((await accept("next", next)).admission.result.kind).toBe(
		"capacity-exceeded",
	);
	finish();
	expect(await closing).toEqual({ tag: "handled" });
	expect(onClose).toHaveBeenCalledTimes(1);
	expect((await accept("next", next)).admission.result.kind).toBe("attached");
});

it("delivers a single unclean local close callback and releases capacity", async () => {
	const host = createWebSocketWitHost({
		scope: "instance",
		limits: {
			connections: 1,
			topicsPerConnection: 1,
			frameBytes: 100,
			inFlight: 2,
			sendTimeoutMs: 1000,
		},
		allow: ["accept", "close"],
	});
	const first = socket();
	const next = socket();
	const onClose = vi.fn(
		async (
			_peer: Parameters<typeof host.wit.close>[0],
			_metadata: { code: number; reason: string; clean: boolean },
		) => ({ tag: "handled" }) as const,
	);
	const component = bindRivetWebSocketComponent(
		host,
		{
			onOpen: async () => ({ tag: "handled" }),
			onMessage: async (peer) => {
				expect(await host.wit.close(peer, 1000, "done")).toEqual({
					tag: "unknown",
				});
				return { tag: "handled" };
			},
			onClose,
		},
		{ inFlight: 2, timeoutMs: 1000 },
	);
	const accept = (id: string, native: WebSocket) =>
		Effect.runPromise(
			component.accept(id, { path: "/" }).pipe(
				Effect.provideService(PendingWebSocket, {
					accept: () => Effect.succeed(native),
				}),
			),
		);
	expect((await accept("first", first)).admission.result.kind).toBe("attached");
	expect(await Effect.runPromise(component.message(first, "close"))).toEqual({
		tag: "handled",
	});
	expect(onClose).toHaveBeenCalledTimes(1);
	expect(onClose.mock.calls[0]?.[1]).toEqual({
		code: 1000,
		reason: "done",
		clean: false,
	});
	expect(
		await Effect.runPromise(
			component.close(first, { code: 1000, reason: "done", clean: true }),
		),
	).toEqual({ tag: "handled" });
	expect(onClose).toHaveBeenCalledTimes(1);
	expect((await accept("next", next)).admission.result.kind).toBe("attached");
});

it("suppresses a native close racing a local close callback", async () => {
	const host = createWebSocketWitHost({
		scope: "instance",
		limits: {
			connections: 1,
			topicsPerConnection: 1,
			frameBytes: 100,
			inFlight: 2,
			sendTimeoutMs: 1000,
		},
		allow: ["accept", "close"],
	});
	let entered!: () => void;
	let finish!: () => void;
	const started = new Promise<void>((resolve) => {
		entered = resolve;
	});
	const pending = new Promise<void>((resolve) => {
		finish = resolve;
	});
	const onClose = vi.fn(async () => {
		entered();
		await pending;
		return { tag: "handled" } as const;
	});
	const component = bindRivetWebSocketComponent(
		host,
		{
			onOpen: async () => ({ tag: "handled" }),
			onMessage: async (peer) => {
				await host.wit.close(peer, 1000, "done");
				return { tag: "handled" };
			},
			onClose,
		},
		{ inFlight: 2, timeoutMs: 1000 },
	);
	const first = socket();
	const accepted = await Effect.runPromise(
		component.accept("first", { path: "/" }).pipe(
			Effect.provideService(PendingWebSocket, {
				accept: () => Effect.succeed(first),
			}),
		),
	);
	expect(accepted.admission.result.kind).toBe("attached");
	const message = Effect.runPromise(component.message(first, "close"));
	await started;
	expect(
		await Effect.runPromise(
			component.close(first, { code: 1000, reason: "done", clean: true }),
		),
	).toEqual({ tag: "handled" });
	expect(onClose).toHaveBeenCalledTimes(1);
	finish();
	expect(await message).toEqual({ tag: "handled" });
});

it("does not hold an unrelated admission behind a local close callback", async () => {
	const host = createWebSocketWitHost({
		scope: "instance",
		limits: {
			connections: 2,
			topicsPerConnection: 1,
			frameBytes: 100,
			inFlight: 2,
			sendTimeoutMs: 1000,
		},
		allow: ["accept", "close"],
	});
	let target: Parameters<typeof host.wit.close>[0] | undefined;
	let entered!: () => void;
	let finish!: () => void;
	const started = new Promise<void>((resolve) => {
		entered = resolve;
	});
	const waiting = new Promise<void>((resolve) => {
		finish = resolve;
	});
	const component = bindRivetWebSocketComponent(
		host,
		{
			onOpen: async () => ({ tag: "handled" }),
			onMessage: async () => {
				if (!target) throw new Error("missing peer");
				await host.wit.close(target, 1000, "done");
				return { tag: "handled" };
			},
			onClose: async () => {
				entered();
				await waiting;
				return { tag: "handled" };
			},
		},
		{ inFlight: 2, timeoutMs: 1000 },
	);
	const accept = (id: string, native: WebSocket) =>
		Effect.runPromise(
			component.accept(id, { path: "/" }).pipe(
				Effect.provideService(PendingWebSocket, {
					accept: () => Effect.succeed(native),
				}),
			),
		);
	const first = socket();
	const firstAdmission = await accept("first", first);
	const secondAdmission = await accept("second", socket());
	if (
		firstAdmission.admission.result.kind !== "attached" ||
		secondAdmission.admission.result.kind !== "attached"
	)
		throw new Error("missing connection");
	target = host.connectionRef(secondAdmission.admission.result.connection);
	const triggering = Effect.runPromise(component.message(first, "close"));
	await started;
	expect(host.detach(firstAdmission.admission.result.connection)).toBe(true);
	const third = accept("third", socket());
	const outcome = await Promise.race([
		third,
		new Promise<"blocked">((resolve) =>
			setTimeout(() => resolve("blocked"), 100),
		),
	]);
	finish();
	await triggering;
	expect(outcome).not.toBe("blocked");
	if (outcome === "blocked") throw new Error("unrelated admission was blocked");
	expect(outcome.admission.result.kind).toBe("attached");
});

it("retires the host if pending local close notifications reach their bound", async () => {
	const host = createWebSocketWitHost({
		scope: "instance",
		limits: {
			connections: 2,
			topicsPerConnection: 1,
			frameBytes: 100,
			inFlight: 2,
			sendTimeoutMs: 1000,
		},
		allow: ["accept", "close"],
	});
	let entered!: () => void;
	let finish!: () => void;
	const started = new Promise<void>((resolve) => {
		entered = resolve;
	});
	const waiting = new Promise<void>((resolve) => {
		finish = resolve;
	});
	const component = bindRivetWebSocketComponent(
		host,
		{
			onOpen: async () => ({ tag: "handled" }),
			onMessage: async () => {
				entered();
				await waiting;
				return { tag: "handled" };
			},
			onClose: async () => ({ tag: "handled" }),
		},
		{ inFlight: 2, timeoutMs: 1000 },
	);
	const accept = async (id: string, native: WebSocket) => {
		const result = await Effect.runPromise(
			component.accept(id, { path: "/" }).pipe(
				Effect.provideService(PendingWebSocket, {
					accept: () => Effect.succeed(native),
				}),
			),
		);
		if (result.admission.result.kind !== "attached")
			throw new Error("missing connection");
		return result.admission.result.connection;
	};
	const first = socket();
	await accept("first", first);
	const second = await accept("second", socket());
	const active = Effect.runPromise(component.message(first, "wait"));
	await started;
	const secondPeer = host.connectionRef(second);
	if (!secondPeer) throw new Error("missing second peer");
	await host.wit.close(secondPeer, 1000, "");
	host.detach(second);
	const third = await accept("third", socket());
	const thirdPeer = host.connectionRef(third);
	if (!thirdPeer) throw new Error("missing third peer");
	await host.wit.close(thirdPeer, 1000, "");
	host.detach(third);
	const fourth = await accept("fourth", socket());
	const peer = host.connectionRef(fourth);
	if (!peer) throw new Error("missing peer");
	expect(await host.wit.close(peer, 1000, "")).toEqual({ tag: "unknown" });
	expect(host.isAvailable()).toBe(false);
	finish();
	expect(await active).toEqual({ tag: "unknown" });
});

it("reports an uncertain local close callback to the triggering event", async () => {
	const host = createWebSocketWitHost({
		scope: "instance",
		limits: {
			connections: 1,
			topicsPerConnection: 1,
			frameBytes: 100,
			inFlight: 2,
			sendTimeoutMs: 1000,
		},
		allow: ["accept", "close"],
	});
	const component = bindRivetWebSocketComponent(
		host,
		{
			onOpen: async () => ({ tag: "handled" }),
			onMessage: async (peer) => {
				await host.wit.close(peer, 1000, "done");
				return { tag: "handled" };
			},
			onClose: async () => ({ tag: "unknown" }),
		},
		{ inFlight: 2, timeoutMs: 1000 },
	);
	const native = socket();
	const accepted = await Effect.runPromise(
		component.accept("first", { path: "/" }).pipe(
			Effect.provideService(PendingWebSocket, {
				accept: () => Effect.succeed(native),
			}),
		),
	);
	expect(accepted.admission.result.kind).toBe("attached");
	expect(await Effect.runPromise(component.message(native, "close"))).toEqual({
		tag: "unknown",
	});
	expect(host.isAvailable()).toBe(false);
});

it("retires a different peer closed by a guest callback", async () => {
	const host = createWebSocketWitHost({
		scope: "instance",
		limits: {
			connections: 2,
			topicsPerConnection: 1,
			frameBytes: 100,
			inFlight: 2,
			sendTimeoutMs: 1000,
		},
		allow: ["accept", "close"],
	});
	let target: Parameters<typeof host.wit.close>[0] | undefined;
	const onClose = vi.fn(
		async (_peer: Parameters<typeof host.wit.close>[0]) =>
			({ tag: "handled" }) as const,
	);
	const component = bindRivetWebSocketComponent(
		host,
		{
			onOpen: async () => ({ tag: "handled" }),
			onMessage: async () => {
				if (!target) throw new Error("missing target");
				expect(await host.wit.close(target, 1000, "other")).toEqual({
					tag: "unknown",
				});
				return { tag: "handled" };
			},
			onClose,
		},
		{ inFlight: 2, timeoutMs: 1000 },
	);
	const accept = (id: string, native: WebSocket) =>
		Effect.runPromise(
			component.accept(id, { path: "/" }).pipe(
				Effect.provideService(PendingWebSocket, {
					accept: () => Effect.succeed(native),
				}),
			),
		);
	const first = socket();
	const second = socket();
	expect((await accept("first", first)).admission.result.kind).toBe("attached");
	const attached = await accept("second", second);
	if (attached.admission.result.kind !== "attached")
		throw new Error("missing connection");
	target = host.connectionRef(attached.admission.result.connection);
	expect(
		await Effect.runPromise(component.message(first, "close-other")),
	).toEqual({ tag: "handled" });
	expect(onClose).toHaveBeenCalledTimes(1);
	expect(onClose.mock.calls[0]?.[0]).toEqual(target);
	expect((await accept("third", socket())).admission.result.kind).toBe(
		"attached",
	);
});

it("waits for the closed peer's active callback before delivering its local close", async () => {
	const host = createWebSocketWitHost({
		scope: "instance",
		limits: {
			connections: 2,
			topicsPerConnection: 1,
			frameBytes: 100,
			inFlight: 3,
			sendTimeoutMs: 1000,
		},
		allow: ["accept", "close"],
	});
	let secondPeer: Parameters<typeof host.wit.close>[0] | undefined;
	let entered!: () => void;
	let release!: () => void;
	const started = new Promise<void>((resolve) => {
		entered = resolve;
	});
	const waiting = new Promise<void>((resolve) => {
		release = resolve;
	});
	const onClose = vi.fn(async () => ({ tag: "handled" }) as const);
	const component = bindRivetWebSocketComponent(
		host,
		{
			onOpen: async () => ({ tag: "handled" }),
			onMessage: async (peer) => {
				if (peer.id === "second") {
					entered();
					await waiting;
				} else {
					if (!secondPeer) throw new Error("missing peer");
					expect(await host.wit.close(secondPeer, 1000, "other")).toEqual({
						tag: "unknown",
					});
				}
				return { tag: "handled" };
			},
			onClose,
		},
		{ inFlight: 3, timeoutMs: 1000 },
	);
	const accept = (id: string, native: WebSocket) =>
		Effect.runPromise(
			component.accept(id, { path: "/" }).pipe(
				Effect.provideService(PendingWebSocket, {
					accept: () => Effect.succeed(native),
				}),
			),
		);
	const first = socket();
	const second = socket();
	expect((await accept("first", first)).admission.result.kind).toBe("attached");
	const attached = await accept("second", second);
	if (attached.admission.result.kind !== "attached")
		throw new Error("missing connection");
	secondPeer = host.connectionRef(attached.admission.result.connection);
	const active = Effect.runPromise(component.message(second, "busy"));
	await started;
	expect(await Effect.runPromise(component.message(first, "close"))).toEqual({
		tag: "handled",
	});
	expect(onClose).not.toHaveBeenCalled();
	release();
	expect(await active).toEqual({ tag: "handled" });
	expect(onClose).toHaveBeenCalledTimes(1);
	expect((await accept("third", socket())).admission.result.kind).toBe(
		"attached",
	);
});

it("releases a timed-out close when the native effect later completes", async () => {
	const host = createWebSocketWitHost({
		scope: "instance",
		limits: {
			connections: 1,
			topicsPerConnection: 1,
			frameBytes: 100,
			inFlight: 2,
			sendTimeoutMs: 5,
		},
		allow: ["accept", "close"],
	});
	let finish!: () => void;
	const pending = new Promise<void>((resolve) => {
		finish = resolve;
	});
	let delivered!: () => void;
	const closed = new Promise<void>((resolve) => {
		delivered = resolve;
	});
	const native = { ...socket(), close: () => Effect.promise(() => pending) };
	const component = bindRivetWebSocketComponent(
		host,
		{
			onOpen: async () => ({ tag: "handled" }),
			onMessage: async (peer) => {
				expect(await host.wit.close(peer, 1000, "late")).toEqual({
					tag: "unknown",
				});
				return { tag: "handled" };
			},
			onClose: async () => {
				delivered();
				return { tag: "handled" };
			},
		},
		{ inFlight: 2, timeoutMs: 1000 },
	);
	const accept = (id: string, socketValue: WebSocket) =>
		Effect.runPromise(
			component.accept(id, { path: "/" }).pipe(
				Effect.provideService(PendingWebSocket, {
					accept: () => Effect.succeed(socketValue),
				}),
			),
		);
	expect((await accept("first", native)).admission.result.kind).toBe(
		"attached",
	);
	expect(await Effect.runPromise(component.message(native, "close"))).toEqual({
		tag: "handled",
	});
	expect(host.occupied()).toBe(true);
	finish();
	await closed;
	await vi.waitFor(async () =>
		expect((await accept("next", socket())).admission.result.kind).toBe(
			"attached",
		),
	);
});

it("drains peers closed from a remote close callback", async () => {
	const host = createWebSocketWitHost({
		scope: "instance",
		limits: {
			connections: 2,
			topicsPerConnection: 1,
			frameBytes: 100,
			inFlight: 2,
			sendTimeoutMs: 1000,
		},
		allow: ["accept", "close"],
	});
	let secondPeer: Parameters<typeof host.wit.close>[0] | undefined;
	const onClose = vi.fn(async (peer: Parameters<typeof host.wit.close>[0]) => {
		if (peer.id === "first") {
			if (!secondPeer) throw new Error("missing second peer");
			expect(await host.wit.close(secondPeer, 1000, "other")).toEqual({
				tag: "unknown",
			});
		}
		return { tag: "handled" } as const;
	});
	const component = bindRivetWebSocketComponent(
		host,
		{
			onOpen: async () => ({ tag: "handled" }),
			onMessage: async () => ({ tag: "handled" }),
			onClose,
		},
		{ inFlight: 1, timeoutMs: 1000 },
	);
	const accept = (id: string, native: WebSocket) =>
		Effect.runPromise(
			component.accept(id, { path: "/" }).pipe(
				Effect.provideService(PendingWebSocket, {
					accept: () => Effect.succeed(native),
				}),
			),
		);
	const first = socket();
	expect((await accept("first", first)).admission.result.kind).toBe("attached");
	const second = await accept("second", socket());
	if (second.admission.result.kind !== "attached")
		throw new Error("missing connection");
	secondPeer = host.connectionRef(second.admission.result.connection);
	expect(
		await Effect.runPromise(
			component.close(first, { code: 1000, reason: "remote", clean: true }),
		),
	).toEqual({ tag: "handled" });
	expect(onClose).toHaveBeenCalledTimes(2);
	expect((await accept("third", socket())).admission.result.kind).toBe(
		"attached",
	);
	expect((await accept("fourth", socket())).admission.result.kind).toBe(
		"attached",
	);
});

it("rejects an undeclared accept before the native upgrade", async () => {
	const host = createWebSocketWitHost({
		scope: "instance",
		limits: {
			connections: 1,
			topicsPerConnection: 1,
			frameBytes: 100,
			inFlight: 1,
			sendTimeoutMs: 1000,
		},
		allow: ["send"],
	});
	const onOpen = vi.fn(async () => ({ tag: "handled" }) as const);
	const component = bindRivetWebSocketComponent(
		host,
		{
			onOpen,
			onMessage: async () => ({ tag: "handled" }),
			onClose: async () => ({ tag: "handled" }),
		},
		{ inFlight: 1, timeoutMs: 1000 },
	);
	const admitted = await Effect.runPromise(
		component.accept("first", { path: "/" }),
	);
	expect(admitted.admission.result).toEqual({ kind: "forbidden" });
	expect(admitted.admission.response.status).toBe(403);
	expect(onOpen).not.toHaveBeenCalled();
	expect(host.occupied()).toBe(false);
});

it("does not bind callbacks to a different host", () => {
	const settings = {
		scope: "instance",
		limits: {
			connections: 1,
			topicsPerConnection: 1,
			frameBytes: 100,
			inFlight: 1,
			sendTimeoutMs: 1000,
		},
		allow: ["accept"] as const,
	};
	const first = createWebSocketWitHost(settings);
	const second = createWebSocketWitHost({ ...settings, scope: "other" });
	const callbacks = createWebSocketComponentCallbacks(
		first,
		{
			onOpen: async () => ({ tag: "handled" }),
			onMessage: async () => ({ tag: "handled" }),
			onClose: async () => ({ tag: "handled" }),
		},
		{ inFlight: 1, timeoutMs: 1000 },
	);
	expect(() => bindRivetWebSocketCallbacks(second, callbacks)).toThrow(
		"different host",
	);
});
