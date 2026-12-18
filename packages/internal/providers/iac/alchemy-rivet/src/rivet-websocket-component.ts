import type { UpgradeOptions, WebSocket } from "@alchemy.run/rivet";
import {
	createWebSocketComponentCallbacks,
	ownsWebSocketComponentCallbacks,
	type WebSocketCallbackLimits,
	type WebSocketComponentHandler,
} from "@hobo/runtime-core/websocket-component-callbacks";
import type {
	createWebSocketWitHost,
	WebSocketOutboundListeners,
} from "@hobo/runtime-core/websocket-wit-host";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { bindRivetWebSocketSessions } from "./rivet-websocket-sessions.js";

type Host = ReturnType<typeof createWebSocketWitHost>;
type OpenMetadata = Parameters<WebSocketComponentHandler["onOpen"]>[1];
type CloseMetadata = Parameters<WebSocketComponentHandler["onClose"]>[1];

type AdmissionEffect = ReturnType<
	ReturnType<typeof bindRivetWebSocketSessions>["accept"]
>;
type CallbackOutcome = Awaited<ReturnType<WebSocketComponentHandler["onOpen"]>>;

export interface RivetWebSocketComponentBindings {
	readonly accept: (
		id: string,
		metadata: OpenMetadata,
		options?: UpgradeOptions,
	) => Effect.Effect<
		{
			readonly admission:
				| Effect.Success<AdmissionEffect>
				| {
						readonly response: HttpServerResponse.HttpServerResponse;
						readonly result: { readonly kind: "forbidden" };
				  };
			readonly callback?: CallbackOutcome;
		},
		Effect.Error<AdmissionEffect>,
		Effect.Services<AdmissionEffect>
	>;
	readonly message: (
		socket: WebSocket,
		value: string | Uint8Array,
	) => Effect.Effect<CallbackOutcome>;
	readonly close: (
		socket: WebSocket,
		metadata: CloseMetadata,
	) => Effect.Effect<CallbackOutcome>;
}

export function bindRivetWebSocketComponent(
	host: Host,
	handler: WebSocketComponentHandler,
	limits: WebSocketCallbackLimits,
): RivetWebSocketComponentBindings {
	const callbacks = createWebSocketComponentCallbacks(host, handler, limits);
	return bindRivetWebSocketCallbacks(host, callbacks);
}

export function bindRivetWebSocketCallbacks(
	host: Host,
	callbacks: ReturnType<typeof createWebSocketComponentCallbacks>,
): RivetWebSocketComponentBindings {
	if (!ownsWebSocketComponentCallbacks(host, callbacks))
		throw new TypeError("WebSocket callbacks belong to a different host");
	const localClosures = new Map<WebSocket, CloseMetadata>();
	const completedLocalClosures = new WeakSet<WebSocket>();
	const activeCallbacks = new Map<WebSocket, number>();
	let flushing = false;
	let outboundDraining = false;
	const outboundEvents: Array<
		| {
				kind: "message";
				args: Parameters<WebSocketOutboundListeners["message"]>;
		  }
		| { kind: "closed"; args: Parameters<WebSocketOutboundListeners["closed"]> }
	> = [];
	const scheduleOutbound = () => {
		queueMicrotask(() => {
			void drainOutbound().catch(() => host.retire());
		});
	};
	async function drainOutbound() {
		if (outboundDraining || flushing || activeCallbacks.size > 0) return;
		outboundDraining = true;
		try {
			while (outboundEvents.length && activeCallbacks.size === 0) {
				const event = outboundEvents.shift();
				if (!event) break;
				if (event.kind === "closed") {
					try {
						if (host.isAvailable()) {
							const outcome = await callbacks.onClose(
								event.args[0],
								event.args[1],
							);
							if (outcome.tag !== "handled") host.retire();
						}
					} finally {
						event.args[2]();
					}
				} else if (host.canReceive(event.args[0])) {
					const outcome = await callbacks.onMessage(...event.args);
					if (outcome.tag !== "handled") host.retire();
				}
			}
		} finally {
			outboundDraining = false;
			if (localClosures.size && activeCallbacks.size === 0)
				scheduleLocalFlush();
			if (outboundEvents.length && activeCallbacks.size === 0)
				scheduleOutbound();
		}
	}
	const enqueueOutbound = (event: (typeof outboundEvents)[number]) => {
		if (outboundEvents.length >= Math.min(host.limits.connections * 2, 64)) {
			host.retire();
			if (event.kind === "closed") event.args[2]();
			return;
		}
		outboundEvents.push(event);
		scheduleOutbound();
	};
	if (
		!host.bindOutboundListeners({
			message: (...args) => enqueueOutbound({ kind: "message", args }),
			closed: (...args) => enqueueOutbound({ kind: "closed", args }),
		})
	)
		throw new TypeError("WebSocket outbound listeners unavailable");
	const scheduleLocalFlush = () => {
		queueMicrotask(() => {
			void flushLocalCloses().then(
				(outcome) => {
					if (outcome) host.retire();
				},
				() => host.retire(),
			);
		});
	};
	const sessions = bindRivetWebSocketSessions(host, (socket, code, reason) => {
		if (
			!localClosures.has(socket) &&
			localClosures.size >= host.limits.connections
		) {
			host.retire();
			return;
		}
		localClosures.set(socket, { code, reason, clean: false });
		scheduleLocalFlush();
	});
	const closing = new WeakSet<WebSocket>();
	const peerFor = (socket: WebSocket) => {
		const connection = sessions.connectionFor(socket);
		return connection && host.connectionRef(connection);
	};
	const enter = (socket: WebSocket) => {
		activeCallbacks.set(socket, (activeCallbacks.get(socket) ?? 0) + 1);
	};
	const leave = (socket: WebSocket) => {
		const count = activeCallbacks.get(socket);
		if (count === undefined || count <= 1) activeCallbacks.delete(socket);
		else activeCallbacks.set(socket, count - 1);
		if (activeCallbacks.size === 0 && outboundEvents.length) scheduleOutbound();
	};
	const flushLocalCloses = async () => {
		if (flushing || outboundDraining || activeCallbacks.size > 0)
			return undefined;
		flushing = true;
		try {
			let uncertain = false;
			let progressed = true;
			let processed = 0;
			while (progressed && processed < host.limits.connections) {
				progressed = false;
				for (const [socket, metadata] of localClosures) {
					if (activeCallbacks.has(socket)) continue;
					if (processed >= host.limits.connections) break;
					processed++;
					progressed = true;
					localClosures.delete(socket);
					if (closing.has(socket)) continue;
					closing.add(socket);
					completedLocalClosures.add(socket);
					try {
						const peer = peerFor(socket);
						if (!peer) uncertain = true;
						else {
							const outcome = await callbacks.onClose(peer, metadata);
							if (outcome.tag !== "handled") uncertain = true;
						}
					} finally {
						sessions.closed(socket);
					}
				}
			}
			return uncertain ? ({ tag: "unknown" } as const) : undefined;
		} finally {
			flushing = false;
			if (localClosures.size > 0 && activeCallbacks.size === 0)
				scheduleLocalFlush();
			if (outboundEvents.length > 0 && activeCallbacks.size === 0)
				scheduleOutbound();
		}
	};
	const accept = Effect.fnUntraced(function* (
		id: string,
		metadata: OpenMetadata,
		options?: UpgradeOptions,
	) {
		if (!host.hasGrant("accept"))
			return {
				admission: {
					response: HttpServerResponse.empty({ status: 403 }),
					result: { kind: "forbidden" } as const,
				},
			};
		const admission = yield* sessions.accept(id, options);
		if (admission.result.kind !== "attached" || !("socket" in admission))
			return { admission };
		const peer = host.connectionRef(admission.result.connection);
		if (!peer) {
			host.retire();
			return { admission, callback: { tag: "unknown" } as const };
		}
		const opened = yield* Effect.promise(async () => {
			enter(admission.socket);
			try {
				return await callbacks.onOpen(peer, metadata);
			} finally {
				leave(admission.socket);
			}
		});
		const localClose = yield* Effect.promise(flushLocalCloses);
		const callback = localClose ? ({ tag: "unknown" } as const) : opened;
		return { admission, callback };
	});
	const message = (socket: WebSocket, value: string | Uint8Array) =>
		Effect.promise(async () => {
			const peer = peerFor(socket);
			const connection = sessions.connectionFor(socket);
			if (
				!peer ||
				!connection ||
				host.isClosing(connection) ||
				closing.has(socket)
			)
				return { tag: "rejected", val: "closed" } as const;
			const frame =
				value instanceof Uint8Array
					? ({ tag: "binary", val: value } as const)
					: ({ tag: "text", val: value } as const);
			enter(socket);
			let outcome: Awaited<ReturnType<typeof callbacks.onMessage>>;
			try {
				outcome = await callbacks.onMessage(peer, frame);
			} finally {
				leave(socket);
			}
			const localClose = await flushLocalCloses();
			return localClose ? ({ tag: "unknown" } as const) : outcome;
		});
	const close = (socket: WebSocket, metadata: CloseMetadata) =>
		Effect.promise(async () => {
			const peer = peerFor(socket);
			if (completedLocalClosures.has(socket))
				return { tag: "handled" } as const;
			if (!peer || closing.has(socket))
				return { tag: "rejected", val: "closed" } as const;
			localClosures.delete(socket);
			closing.add(socket);
			try {
				enter(socket);
				let outcome: Awaited<ReturnType<typeof callbacks.onClose>>;
				try {
					outcome = await callbacks.onClose(peer, metadata);
				} finally {
					leave(socket);
				}
				const localClose = await flushLocalCloses();
				return localClose ? ({ tag: "unknown" } as const) : outcome;
			} finally {
				sessions.closed(socket);
			}
		});
	return Object.freeze({ accept, message, close });
}
