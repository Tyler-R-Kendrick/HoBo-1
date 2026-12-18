import {
	type WebSocket as RivetWebSocket,
	type UpgradeOptions,
	upgrade,
} from "@alchemy.run/rivet";
import {
	createWebSocketSessions,
	type WebSocketConnection,
	type WebSocketSessionLimits,
	type WebSocketSessionRegistry,
} from "@hobo/runtime-core/websocket-sessions";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

function transportFor(
	socket: RivetWebSocket,
	onLocalClose?: (socket: RivetWebSocket, code: number, reason: string) => void,
) {
	return {
		send: async (frame: string | Uint8Array) => {
			await Effect.runPromise(socket.send(frame));
			return "unknown" as const;
		},
		close: async (code: number, reason: string) => {
			await Effect.runPromise(socket.close(code, reason));
			onLocalClose?.(socket, code, reason);
			return "unknown" as const;
		},
	};
}

export function createRivetWebSocketSessions(limits: WebSocketSessionLimits) {
	return bindRivetWebSocketSessions(createWebSocketSessions(limits));
}

export function bindRivetWebSocketSessions(
	sessions: WebSocketSessionRegistry,
	onLocalClose?: (socket: RivetWebSocket, code: number, reason: string) => void,
) {
	const sockets = new WeakMap<RivetWebSocket, WebSocketConnection>();
	function bind(id: string, socket: RivetWebSocket) {
		if (sockets.has(socket)) return { kind: "duplicate-socket" } as const;
		const result = sessions.attach(id, transportFor(socket, onLocalClose));
		if (result.kind === "attached") sockets.set(socket, result.connection);
		return result;
	}
	function connectionFor(
		socket: RivetWebSocket,
	): WebSocketConnection | undefined {
		return sockets.get(socket);
	}
	function closed(socket: RivetWebSocket): boolean {
		const connection = sockets.get(socket);
		if (!connection) return false;
		sockets.delete(socket);
		return sessions.detach(connection);
	}
	const accept = Effect.fnUntraced(function* (
		id: string,
		options?: UpgradeOptions,
	) {
		const admission = sessions.reserve(id);
		if (admission.kind !== "reserved") {
			const status =
				admission.kind === "invalid-id"
					? 400
					: admission.kind === "duplicate-id"
						? 409
						: 503;
			return {
				response: HttpServerResponse.empty({ status }),
				result: admission,
			};
		}
		return yield* Effect.gen(function* () {
			const [response, socket] = yield* upgrade(options);
			if (sockets.has(socket))
				return { response, socket, result: { kind: "unknown" } as const };
			const result = sessions.activate(
				admission.reservation,
				transportFor(socket, onLocalClose),
			);
			if (result.kind !== "attached")
				return { response, socket, result: { kind: "unknown" } as const };
			sockets.set(socket, result.connection);
			return { response, socket, result };
		}).pipe(
			Effect.ensuring(
				Effect.sync(() => {
					sessions.release(admission.reservation);
				}),
			),
		);
	});
	return Object.freeze({
		accept,
		bind,
		closed,
		connectionFor,
		subscribe: sessions.subscribe,
		unsubscribe: sessions.unsubscribe,
		send: sessions.send,
		close: sessions.close,
		broadcast: sessions.broadcast,
	});
}
