import type * as Wit from "@hobo/runtime-wit/websocket";
import { isJsonString } from "./json.js";
import { synchronousResult } from "./synchronous-result.js";
import type {
	WebSocketConnection,
	WebSocketReservation,
	WebSocketReserveOutcome,
	WebSocketTransport,
} from "./websocket-sessions.js";

export interface WebSocketConnectDriver {
	verify(endpoint: string): boolean;
	retire?(): void;
	open(
		endpoint: string,
		context: Readonly<{
			signal: AbortSignal;
			closed: (metadata: WebSocketConnectClose) => void;
			message: (frame: Wit.Frame) => void;
			failed: () => void;
		}>,
	): Promise<
		| {
				readonly kind: "connected";
				readonly transport: WebSocketTransport;
				readonly bind: (peer: Wit.Connection) => boolean;
		  }
		| { readonly kind: "closed" }
		| { readonly kind: "unknown" }
	>;
}

export interface WebSocketConnectClose {
	readonly code: number;
	readonly reason: string;
	readonly clean: boolean;
}

export interface WebSocketConnectHost {
	reserve(id: string): WebSocketReserveOutcome;
	release(reservation: WebSocketReservation): boolean;
	activate(
		reservation: WebSocketReservation,
		transport: WebSocketTransport,
	):
		| { readonly kind: "attached"; readonly connection: WebSocketConnection }
		| { readonly kind: "invalid-reservation" };
	detach(connection: WebSocketConnection): boolean;
	connectionRef(connection: WebSocketConnection): Wit.Connection | undefined;
	isClosing(connection: WebSocketConnection): boolean;
	isAvailable(): boolean;
	retire(): void;
}

export function createWebSocketConnectBoundary(options: {
	readonly host: WebSocketConnectHost;
	readonly driver: WebSocketConnectDriver;
	readonly maxInFlight: number;
	readonly timeoutMs: number;
	readonly onClosed: (
		peer: Wit.Connection,
		metadata: WebSocketConnectClose,
		release: () => void,
	) => void;
	readonly onMessage: (peer: Wit.Connection, frame: Wit.Frame) => void;
}) {
	const { host, driver, maxInFlight, timeoutMs, onClosed, onMessage } = options;
	const verify = driver.verify;
	const open = driver.open;
	const retireDriver = driver.retire;
	if (
		!Number.isSafeInteger(maxInFlight) ||
		maxInFlight < 1 ||
		maxInFlight > 10_000 ||
		!(verify instanceof Function) ||
		!(open instanceof Function) ||
		!(onClosed instanceof Function) ||
		!(onMessage instanceof Function) ||
		!Number.isSafeInteger(timeoutMs) ||
		timeoutMs < 1 ||
		timeoutMs > 300_000
	)
		throw new TypeError("Invalid WebSocket connection limits");
	let active = 0;
	let next = 0n;
	const maxSequence = (1n << 64n) - 1n;
	let retired = false;
	const authorized = (endpoint: string) =>
		synchronousResult(verify.call(driver, endpoint)) === true;
	return Object.freeze({
		retire() {
			if (retired) return;
			retired = true;
			try {
				if (retireDriver instanceof Function)
					synchronousResult(retireDriver.call(driver));
			} catch {}
		},
		occupied: () => active > 0,
		async connect(endpoint: string): Promise<Wit.ConnectOutcome> {
			if (retired || !host.isAvailable())
				return { tag: "rejected", val: "unavailable" };
			if (
				!isJsonString(endpoint) ||
				endpoint.length === 0 ||
				endpoint.length > 2048 ||
				new TextEncoder().encode(endpoint).byteLength > 2048
			)
				return { tag: "rejected", val: "invalid-argument" };
			try {
				if (!authorized(endpoint)) return { tag: "rejected", val: "forbidden" };
			} catch {
				return { tag: "rejected", val: "unavailable" };
			}
			if (active >= maxInFlight)
				return { tag: "rejected", val: "capacity-exceeded" };
			let reservation: WebSocketReservation | undefined;
			for (
				let attempt = 0;
				attempt <= 10_000 && next < maxSequence;
				attempt++
			) {
				const outcome = host.reserve(`outbound-${++next}`);
				if (outcome.kind === "reserved") {
					reservation = outcome.reservation;
					break;
				}
				if (outcome.kind !== "duplicate-id")
					return {
						tag: "rejected",
						val:
							outcome.kind === "invalid-id" ? "invalid-argument" : outcome.kind,
					};
			}
			if (!reservation) return { tag: "rejected", val: "capacity-exceeded" };
			const held = reservation;
			const controller = new AbortController();
			let completed = false;
			let dispatched = false;
			let closed = false;
			let issued: Wit.Connection | undefined;
			let attached: WebSocketConnection | undefined;
			const deadline = performance.now() + timeoutMs;
			active++;
			return new Promise<Wit.ConnectOutcome>((resolve) => {
				let timer: ReturnType<typeof setTimeout>;
				try {
					timer = setTimeout(() => {
						if (completed) return;
						completed = true;
						controller.abort();
						if (!dispatched) host.release(held);
						resolve({ tag: "unknown" });
					}, timeoutMs);
				} catch {
					active--;
					host.release(held);
					resolve({ tag: "rejected", val: "unavailable" });
					return;
				}
				const finish = (outcome: Wit.ConnectOutcome) => {
					if (completed) return;
					completed = true;
					clearTimeout(timer);
					resolve(outcome);
				};
				const closeLate = (transport: WebSocketTransport) => {
					try {
						if (transport.close)
							void Promise.resolve(
								transport.close(1000, "connection expired"),
							).catch(() => {});
					} catch {}
				};
				const releaseAttached = () => {
					if (attached) host.detach(attached);
				};
				const closedNotice = (metadata: WebSocketConnectClose) => {
					if (closed) return;
					closed = true;
					if (issued) {
						try {
							onClosed(issued, metadata, releaseAttached);
						} catch {
							host.retire();
							releaseAttached();
						}
					} else if (attached) host.detach(attached);
					else host.release(held);
					if (!issued) finish({ tag: "unknown" });
				};
				const messageNotice = (frame: Wit.Frame) => {
					if (closed) return;
					if (attached && host.isClosing(attached)) return;
					if (!issued) {
						host.retire();
						controller.abort();
						finish({ tag: "unknown" });
						return;
					}
					try {
						onMessage(issued, frame);
					} catch {
						host.retire();
					}
				};
				void Promise.resolve()
					.then(async () => {
						if (completed) return;
						if (performance.now() >= deadline) {
							controller.abort();
							host.release(held);
							finish({ tag: "unknown" });
							return;
						}
						try {
							if (retired || !host.isAvailable() || !authorized(endpoint)) {
								host.release(held);
								finish({
									tag: "rejected",
									val:
										!retired && host.isAvailable()
											? "forbidden"
											: "unavailable",
								});
								return;
							}
						} catch {
							host.release(held);
							finish({ tag: "rejected", val: "unavailable" });
							return;
						}
						if (performance.now() >= deadline) {
							controller.abort();
							host.release(held);
							finish({ tag: "unknown" });
							return;
						}
						dispatched = true;
						const outcome = await open.call(
							driver,
							endpoint,
							Object.freeze({
								signal: controller.signal,
								closed: closedNotice,
								message: messageNotice,
								failed: () => {
									host.retire();
									controller.abort();
									finish({ tag: "unknown" });
								},
							}),
						);
						if (outcome.kind === "closed") {
							closedNotice({ code: 1006, reason: "", clean: false });
							finish({ tag: "unknown" });
							return;
						}
						if (outcome.kind !== "connected") {
							finish({ tag: "unknown" });
							return;
						}
						let stillAuthorized = false;
						try {
							stillAuthorized = authorized(endpoint);
						} catch {}
						if (
							completed ||
							closed ||
							retired ||
							!host.isAvailable() ||
							!stillAuthorized ||
							performance.now() >= deadline
						) {
							controller.abort();
							closeLate(outcome.transport);
							finish({ tag: "unknown" });
							return;
						}
						const activation = host.activate(held, outcome.transport);
						if (activation.kind !== "attached") {
							closeLate(outcome.transport);
							finish({ tag: "unknown" });
							return;
						}
						attached = activation.connection;
						const peer = host.connectionRef(attached);
						let bound = false;
						try {
							bound =
								peer !== undefined &&
								synchronousResult(outcome.bind(peer)) === true;
						} catch {}
						try {
							stillAuthorized = authorized(endpoint);
						} catch {
							stillAuthorized = false;
						}
						if (
							!peer ||
							!bound ||
							closed ||
							!host.isAvailable() ||
							!stillAuthorized ||
							performance.now() >= deadline
						) {
							controller.abort();
							closeLate(outcome.transport);
							host.retire();
							finish({ tag: "unknown" });
							return;
						}
						issued = peer;
						finish({ tag: "connected", val: peer });
					})
					.catch(() => finish({ tag: "unknown" }))
					.finally(() => {
						active--;
					});
			});
		},
	});
}
