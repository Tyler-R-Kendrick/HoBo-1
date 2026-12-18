import { isJsonString } from "./json.js";
import { createTimedOperationBoundary } from "./timed-operation-boundary.js";

export type WebSocketFrame = string | Uint8Array;
export interface WebSocketTransport {
	send(frame: WebSocketFrame): Promise<"accepted" | "unknown">;
	close?(code: number, reason: string): Promise<"accepted" | "unknown">;
}
export interface WebSocketConnection {
	readonly id: string;
}
export interface WebSocketReservation {
	readonly id: string;
}
export interface WebSocketSessionLimits {
	readonly connections: number;
	readonly topicsPerConnection: number;
	readonly frameBytes: number;
	readonly inFlight: number;
	readonly sendTimeoutMs: number;
}
export type WebSocketSendOutcome =
	| "accepted"
	| "closed"
	| "invalid-frame"
	| "capacity-exceeded"
	| "unknown";
export type WebSocketAttachOutcome =
	| { readonly kind: "attached"; readonly connection: WebSocketConnection }
	| {
			readonly kind:
				| "invalid-id"
				| "duplicate-id"
				| "capacity-exceeded"
				| "unavailable";
	  };
export type WebSocketReserveOutcome =
	| { readonly kind: "reserved"; readonly reservation: WebSocketReservation }
	| {
			readonly kind:
				| "invalid-id"
				| "duplicate-id"
				| "capacity-exceeded"
				| "unavailable";
	  };
export type WebSocketSubscribeOutcome =
	| "subscribed"
	| "closed"
	| "invalid-topic"
	| "capacity-exceeded";

interface Session {
	readonly connection: WebSocketConnection;
	readonly transport: WebSocketTransport;
	readonly topics: Set<string>;
	closing: boolean;
}

const encoder = new TextEncoder();
function validName(value: string): boolean {
	return (
		value.length > 0 &&
		value.length <= 128 &&
		encoder.encode(value).byteLength <= 128
	);
}
function positiveInteger(value: number, maximum: number): boolean {
	return Number.isSafeInteger(value) && value > 0 && value <= maximum;
}

export function createWebSocketSessions(limits: WebSocketSessionLimits) {
	const {
		connections,
		topicsPerConnection,
		frameBytes,
		inFlight,
		sendTimeoutMs,
	} = limits;
	if (
		!positiveInteger(connections, 10_000) ||
		!positiveInteger(topicsPerConnection, 256) ||
		!positiveInteger(frameBytes, 1_048_576) ||
		!positiveInteger(inFlight, 10_000) ||
		!positiveInteger(sendTimeoutMs, 300_000)
	)
		throw new TypeError("Invalid WebSocket session limits");
	const sessions = new Map<string, Session>();
	const reservations = new Map<string, WebSocketReservation>();
	const sendBoundary = createTimedOperationBoundary(inFlight, sendTimeoutMs);
	function current(connection: WebSocketConnection): Session | undefined {
		const session = sessions.get(connection.id);
		return session?.connection === connection ? session : undefined;
	}
	function reserve(id: string): WebSocketReserveOutcome {
		if (!validName(id)) return { kind: "invalid-id" };
		if (sessions.has(id) || reservations.has(id))
			return { kind: "duplicate-id" };
		if (sessions.size + reservations.size >= connections)
			return { kind: "capacity-exceeded" };
		const reservation = Object.freeze({ id });
		reservations.set(id, reservation);
		return { kind: "reserved", reservation };
	}
	function release(reservation: WebSocketReservation): boolean {
		if (reservations.get(reservation.id) !== reservation) return false;
		return reservations.delete(reservation.id);
	}
	function activate(
		reservation: WebSocketReservation,
		transport: WebSocketTransport,
	):
		| { readonly kind: "attached"; readonly connection: WebSocketConnection }
		| { readonly kind: "invalid-reservation" } {
		if (!release(reservation)) return { kind: "invalid-reservation" };
		const connection = Object.freeze({ id: reservation.id });
		sessions.set(reservation.id, {
			connection,
			transport,
			topics: new Set(),
			closing: false,
		});
		return { kind: "attached", connection };
	}
	function attach(
		id: string,
		transport: WebSocketTransport,
	): WebSocketAttachOutcome {
		const result = reserve(id);
		if (result.kind !== "reserved") return result;
		const attached = activate(result.reservation, transport);
		if (attached.kind !== "attached")
			throw new Error("WebSocket reservation disappeared");
		return attached;
	}
	function detach(connection: WebSocketConnection): boolean {
		if (!current(connection)) return false;
		return sessions.delete(connection.id);
	}
	function subscribe(
		connection: WebSocketConnection,
		topic: string,
	): WebSocketSubscribeOutcome {
		const session = current(connection);
		if (!session || session.closing) return "closed";
		if (!validName(topic)) return "invalid-topic";
		if (session.topics.has(topic)) return "subscribed";
		if (session.topics.size >= topicsPerConnection) return "capacity-exceeded";
		session.topics.add(topic);
		return "subscribed";
	}
	function unsubscribe(
		connection: WebSocketConnection,
		topic: string,
	): "unsubscribed" | "closed" | "invalid-topic" {
		const session = current(connection);
		if (!session || session.closing) return "closed";
		if (!validName(topic)) return "invalid-topic";
		session.topics.delete(topic);
		return "unsubscribed";
	}
	function send(
		connection: WebSocketConnection,
		frame: WebSocketFrame,
	): Promise<WebSocketSendOutcome> {
		const session = current(connection);
		if (!session || session.closing) return Promise.resolve("closed");
		if (isJsonString(frame) && frame.length > frameBytes)
			return Promise.resolve("invalid-frame");
		const bytes = isJsonString(frame)
			? encoder.encode(frame).byteLength
			: frame.byteLength;
		if (bytes > frameBytes) return Promise.resolve("invalid-frame");
		const snapshot = isJsonString(frame) ? frame : frame.slice();
		return sendBoundary.run<WebSocketSendOutcome>(
			"capacity-exceeded",
			"unknown",
			async () => {
				if (!current(connection) || session.closing) return "closed";
				const outcome = await session.transport.send(snapshot);
				return outcome === "accepted" ? "accepted" : "unknown";
			},
		);
	}
	function isClosing(connection: WebSocketConnection): boolean {
		return current(connection)?.closing === true;
	}
	function close(
		connection: WebSocketConnection,
		code: number,
		reason: string,
	): Promise<
		| "accepted"
		| "unknown"
		| "closed"
		| "unsupported"
		| "invalid-argument"
		| "capacity-exceeded"
	> {
		const session = current(connection);
		if (!session || session.closing) return Promise.resolve("closed");
		if (
			!Number.isInteger(code) ||
			!(
				[
					1000, 1001, 1002, 1003, 1007, 1008, 1009, 1010, 1011, 1012, 1013,
					1014,
				].includes(code) ||
				(code >= 3000 && code <= 4999)
			) ||
			!isJsonString(reason) ||
			encoder.encode(reason).byteLength > 123
		)
			return Promise.resolve("invalid-argument");
		const closeTransport = session.transport.close;
		if (!closeTransport) return Promise.resolve("unsupported");
		return sendBoundary.run("capacity-exceeded", "unknown", async () => {
			if (current(connection) !== session || session.closing) return "closed";
			session.closing = true;
			return (await closeTransport.call(session.transport, code, reason)) ===
				"accepted"
				? "accepted"
				: "unknown";
		});
	}
	async function broadcast(
		topic: string,
		frame: WebSocketFrame,
	): Promise<
		| { readonly kind: "invalid-topic" }
		| {
				readonly kind: "completed";
				readonly outcomes: readonly {
					readonly connection: WebSocketConnection;
					readonly outcome: WebSocketSendOutcome;
				}[];
		  }
	> {
		if (!validName(topic)) return { kind: "invalid-topic" };
		const recipients = [...sessions.values()].filter(
			(session) => !session.closing && session.topics.has(topic),
		);
		const outcomes = await Promise.all(
			recipients.map(async (session) => ({
				connection: session.connection,
				outcome: await send(session.connection, frame),
			})),
		);
		return { kind: "completed", outcomes };
	}
	return Object.freeze({
		occupied: () =>
			sessions.size > 0 || reservations.size > 0 || sendBoundary.occupied(),
		reserve,
		release,
		activate,
		attach,
		detach,
		isClosing,
		close,
		subscribe,
		unsubscribe,
		send,
		broadcast,
	});
}

export type WebSocketSessionRegistry = ReturnType<
	typeof createWebSocketSessions
>;
