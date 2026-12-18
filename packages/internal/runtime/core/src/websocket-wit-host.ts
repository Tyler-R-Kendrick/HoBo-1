import type * as Wit from "@hobo/runtime-wit/websocket";
import {
	type AsyncComponentLifecycle,
	registerAsyncComponentHost,
	revokeAsyncComponentHost,
} from "./bindle-async-component.js";
import {
	type BindleResourceGraph,
	type BindleWebSocketDefinition,
	compileBindleWebSocketDefinitionGrant,
	compileBindleWebSocketGrant,
} from "./bindle-websocket-grants.js";
import { synchronousResult } from "./synchronous-result.js";
import {
	createWebSocketConnectBoundary,
	type WebSocketConnectClose,
	type WebSocketConnectDriver,
} from "./websocket-connect.js";
import {
	createWebSocketSessions,
	type WebSocketAttachOutcome,
	type WebSocketConnection,
	type WebSocketFrame,
	type WebSocketReservation,
	type WebSocketSendOutcome,
	type WebSocketSessionLimits,
	type WebSocketTransport,
} from "./websocket-sessions.js";

export type WebSocketWitOperation =
	| "accept"
	| "connect"
	| "send"
	| "subscribe"
	| "broadcast"
	| "close";
export interface WebSocketWitHostOptions {
	readonly scope: string;
	readonly limits: WebSocketSessionLimits;
	readonly allow: readonly WebSocketWitOperation[];
	readonly outboundDriver?: WebSocketConnectDriver | undefined;
}
export type {
	WebSocketConnectClose,
	WebSocketConnectDriver,
} from "./websocket-connect.js";
export interface WebSocketOutboundListeners {
	message(peer: Wit.Connection, frame: Wit.Frame): void;
	closed(
		peer: Wit.Connection,
		metadata: WebSocketConnectClose,
		release: () => void,
	): void;
}
export interface WebSocketWitHost {
	limits: typeof Wit.limits;
	connect: typeof Wit.connect;
	send: typeof Wit.send;
	subscribe: typeof Wit.subscribe;
	unsubscribe: typeof Wit.unsubscribe;
	broadcast: typeof Wit.broadcast;
	close: typeof Wit.close;
}

const maxGeneration = (1n << 64n) - 1n;
const encoder = new TextEncoder();
export function createBindleWebSocketWitHost(
	graph: BindleResourceGraph,
	options: Omit<WebSocketWitHostOptions, "allow">,
) {
	const grant = compileBindleWebSocketGrant(graph);
	return createWebSocketWitHost({ ...options, allow: grant.allow });
}
export function createBindleWebSocketWitHostForDefinition(
	definition: BindleWebSocketDefinition,
	applicationName: string,
	options: Omit<WebSocketWitHostOptions, "allow">,
) {
	const grant = compileBindleWebSocketDefinitionGrant(
		definition,
		applicationName,
	);
	return createWebSocketWitHost({ ...options, allow: grant.allow });
}
function sendOutcome(outcome: WebSocketSendOutcome): Wit.SendOutcome {
	if (outcome === "accepted" || outcome === "unknown") return { tag: outcome };
	return {
		tag: "rejected",
		val: outcome === "invalid-frame" ? "invalid-argument" : outcome,
	};
}

export function createWebSocketWitHost(options: WebSocketWitHostOptions) {
	const { scope } = options;
	if (
		scope.length === 0 ||
		scope.length > 128 ||
		encoder.encode(scope).byteLength > 128
	)
		throw new TypeError("Invalid WebSocket activation scope");
	const limits = Object.freeze({ ...options.limits });
	const sessions = createWebSocketSessions(limits);
	const allowed = new Set(options.allow);
	if (
		options.allow.length > 6 ||
		allowed.size !== options.allow.length ||
		[...allowed].some(
			(operation) =>
				![
					"accept",
					"connect",
					"send",
					"subscribe",
					"broadcast",
					"close",
				].includes(operation),
		)
	)
		throw new TypeError("Invalid WebSocket operation grants");
	const pending = new WeakMap<WebSocketReservation, bigint>();
	const references = new WeakMap<WebSocketConnection, Wit.Connection>();
	const active = new Map<
		string,
		{ connection: WebSocketConnection; reference: Wit.Connection }
	>();
	let generation = 0n;
	let enabled = true;
	let callbackBound = false;
	let retireGroup: (() => void) | undefined;
	let groupAvailable: (() => boolean) | undefined;
	let outboundListeners: WebSocketOutboundListeners | undefined;
	let outboundBoundary:
		| ReturnType<typeof createWebSocketConnectBoundary>
		| undefined;
	const lifecycle: AsyncComponentLifecycle = {
		available: () => enabled,
		occupied: () =>
			sessions.occupied() ||
			callbackBound ||
			outboundBoundary?.occupied() === true,
		fail: () => {
			enabled = false;
			outboundBoundary?.retire();
		},
		starting: false,
		unresolved: false,
		deadline: 0,
	};
	const available = () => {
		if (enabled && groupAvailable !== undefined && !groupAvailable()) {
			enabled = false;
			outboundBoundary?.retire();
			retireGroup?.();
		}
		return (
			enabled && (!lifecycle.starting || performance.now() < lifecycle.deadline)
		);
	};
	function reserve(id: string) {
		if (!available() || lifecycle.starting)
			return { kind: "unavailable" } as const;
		if (generation === maxGeneration)
			return { kind: "capacity-exceeded" } as const;
		const result = sessions.reserve(id);
		if (result.kind === "reserved")
			pending.set(result.reservation, ++generation);
		return result;
	}
	function release(reservation: WebSocketReservation): boolean {
		const released = sessions.release(reservation);
		if (released) pending.delete(reservation);
		return released;
	}
	function activate(
		reservation: WebSocketReservation,
		transport: WebSocketTransport,
	) {
		const number = pending.get(reservation);
		if (number === undefined) return { kind: "invalid-reservation" } as const;
		if (!available()) {
			release(reservation);
			return { kind: "invalid-reservation" } as const;
		}
		const result = sessions.activate(reservation, transport);
		if (result.kind === "attached") {
			pending.delete(reservation);
			const reference = Object.freeze({
				scope,
				id: result.connection.id,
				generation: number,
			});
			references.set(result.connection, reference);
			active.set(reference.id, { connection: result.connection, reference });
		}
		return result;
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
		if (!sessions.detach(connection)) return false;
		const entry = active.get(connection.id);
		if (entry?.connection === connection) active.delete(connection.id);
		return true;
	}
	function resolve(peer: Wit.Connection): WebSocketConnection | undefined {
		if (peer.scope !== scope) return undefined;
		const entry = active.get(peer.id);
		return entry?.reference.generation === peer.generation
			? entry.connection
			: undefined;
	}
	function retire() {
		enabled = false;
		outboundBoundary?.retire();
		revokeAsyncComponentHost(wit);
		retireGroup?.();
	}
	if (options.outboundDriver !== undefined) {
		outboundBoundary = createWebSocketConnectBoundary({
			host: {
				reserve,
				release,
				activate,
				detach,
				connectionRef: (connection) => references.get(connection),
				isClosing: sessions.isClosing,
				isAvailable: available,
				retire,
			},
			driver: options.outboundDriver,
			maxInFlight: limits.inFlight,
			timeoutMs: limits.sendTimeoutMs,
			onMessage: (peer, frame) => {
				if (!outboundListeners) {
					retire();
					return;
				}
				outboundListeners.message(peer, frame);
			},
			onClosed: (peer, metadata, releaseConnection) => {
				if (!outboundListeners) {
					retire();
					releaseConnection();
					return;
				}
				outboundListeners.closed(peer, metadata, releaseConnection);
			},
		});
	}
	function frame(message: Wit.Frame): WebSocketFrame | undefined {
		if (message.tag === "binary")
			return message.val.byteLength <= limits.frameBytes
				? message.val
				: undefined;
		if (
			message.tag === "text" &&
			message.val.length <= limits.frameBytes &&
			encoder.encode(message.val).byteLength <= limits.frameBytes
		)
			return message.val;
		return undefined;
	}
	const wit: WebSocketWitHost = {
		limits: async () =>
			available()
				? {
						tag: "available",
						val: { ...limits, sendTimeoutMs: BigInt(limits.sendTimeoutMs) },
					}
				: { tag: "unavailable" },
		connect: async (endpoint) => {
			if (!available()) return { tag: "rejected", val: "unavailable" };
			if (!allowed.has("connect")) return { tag: "rejected", val: "forbidden" };
			if (!outboundBoundary) return { tag: "rejected", val: "unsupported" };
			if (!outboundListeners) return { tag: "rejected", val: "unavailable" };
			return outboundBoundary.connect(endpoint);
		},
		close: async (peer, code, reason) => {
			if (!available()) return { tag: "rejected", val: "unavailable" };
			if (!allowed.has("close")) return { tag: "rejected", val: "forbidden" };
			const connection = resolve(peer);
			if (!connection) return { tag: "rejected", val: "closed" };
			const outcome = await sessions.close(connection, code, reason);
			if (!available()) return { tag: "unknown" };
			if (outcome === "accepted" || outcome === "unknown")
				return { tag: outcome };
			return { tag: "rejected", val: outcome };
		},
		send: async (peer, message) => {
			if (!available()) return { tag: "rejected", val: "unavailable" };
			if (!allowed.has("send")) return { tag: "rejected", val: "forbidden" };
			const connection = resolve(peer);
			if (!connection) return { tag: "rejected", val: "closed" };
			const value = frame(message);
			if (value === undefined)
				return { tag: "rejected", val: "invalid-argument" };
			const outcome = await sessions.send(connection, value);
			return available() ? sendOutcome(outcome) : { tag: "unknown" };
		},
		subscribe: async (peer, topic) => membership(peer, topic, true),
		unsubscribe: async (peer, topic) => membership(peer, topic, false),
		broadcast: async (topic, message) => {
			if (!available()) return { tag: "rejected", val: "unavailable" };
			if (!allowed.has("broadcast"))
				return { tag: "rejected", val: "forbidden" };
			const value = frame(message);
			if (value === undefined)
				return { tag: "rejected", val: "invalid-argument" };
			const result = await sessions.broadcast(topic, value);
			if (!available()) return { tag: "unknown" };
			if (result.kind === "invalid-topic")
				return { tag: "rejected", val: "invalid-argument" };
			const outcomes: Wit.RecipientOutcome[] = [];
			for (const item of result.outcomes) {
				const reference = references.get(item.connection);
				if (!reference) return { tag: "rejected", val: "unavailable" };
				outcomes.push({
					connection: reference,
					outcome: sendOutcome(item.outcome),
				});
			}
			return { tag: "completed", val: outcomes };
		},
	};
	function membership(
		peer: Wit.Connection,
		topic: string,
		subscribe: boolean,
	): Wit.MembershipOutcome {
		if (!available()) return { tag: "rejected", val: "unavailable" };
		if (!allowed.has("subscribe")) return { tag: "rejected", val: "forbidden" };
		const connection = resolve(peer);
		if (!connection) return { tag: "rejected", val: "closed" };
		const result = subscribe
			? sessions.subscribe(connection, topic)
			: sessions.unsubscribe(connection, topic);
		if (result === "subscribed" || result === "unsubscribed")
			return { tag: "committed" };
		return {
			tag: "rejected",
			val: result === "invalid-topic" ? "invalid-argument" : result,
		};
	}
	registerAsyncComponentHost(wit, lifecycle, "websocket");
	return Object.freeze({
		reserve,
		release,
		activate,
		attach,
		detach,
		isClosing: sessions.isClosing,
		close: sessions.close,
		occupied: () =>
			sessions.occupied() || outboundBoundary?.occupied() === true,
		limits,
		hasGrant: (operation: WebSocketWitOperation) => allowed.has(operation),
		isAvailable: available,
		bindOutboundListeners: (listeners: WebSocketOutboundListeners) => {
			if (outboundListeners || !available() || lifecycle.starting) return false;
			try {
				const message = listeners.message;
				const closed = listeners.closed;
				if (!(message instanceof Function) || !(closed instanceof Function))
					return false;
				outboundListeners = Object.freeze({
					message: (peer: Wit.Connection, frame: Wit.Frame) => {
						if (
							synchronousResult(message.call(listeners, peer, frame)) !==
							undefined
						)
							throw new TypeError(
								"Outbound message listener must be synchronous",
							);
					},
					closed: (
						peer: Wit.Connection,
						metadata: WebSocketConnectClose,
						releaseConnection: () => void,
					) => {
						if (
							synchronousResult(
								closed.call(listeners, peer, metadata, releaseConnection),
							) !== undefined
						)
							throw new TypeError(
								"Outbound close listener must be synchronous",
							);
					},
				});
				return true;
			} catch {
				return false;
			}
		},
		claimCallbackDispatcher: () => {
			if (callbackBound || !available() || lifecycle.starting) return false;
			callbackBound = true;
			return true;
		},
		linkRetirement: (retire: () => void, current: () => boolean) => {
			if (retireGroup !== undefined || callbackBound || !available())
				return false;
			retireGroup = retire;
			groupAvailable = current;
			return true;
		},
		isCurrent: (peer: Wit.Connection) =>
			available() && resolve(peer) !== undefined,
		canReceive: (peer: Wit.Connection) => {
			if (!available()) return false;
			const connection = resolve(peer);
			return connection !== undefined && !sessions.isClosing(connection);
		},
		retire,
		subscribe: sessions.subscribe,
		unsubscribe: sessions.unsubscribe,
		send: sessions.send,
		broadcast: sessions.broadcast,
		connectionRef: (connection: WebSocketConnection) =>
			references.get(connection),
		wit: Object.freeze(wit),
	});
}
