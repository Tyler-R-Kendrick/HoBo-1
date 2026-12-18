/* oxlint-disable anti-slop/no-runtime-typeof */
import type { WebSocketConnectDriver } from "@hobo/runtime-core/websocket-wit-host";

type Frame = Parameters<
	Parameters<WebSocketConnectDriver["open"]>[1]["message"]
>[0];

export interface RivetWebSocketOutboundOptions {
	readonly verify: (endpoint: string) => boolean;
	readonly pendingFrames: number;
}
export function createRivetWebSocketOutboundDriver(
	options: RivetWebSocketOutboundOptions & {
		readonly frameBytes: number;
	},
): WebSocketConnectDriver {
	const { verify, frameBytes, pendingFrames } = options;
	if (
		!(verify instanceof Function) ||
		!Number.isSafeInteger(frameBytes) ||
		frameBytes < 1 ||
		frameBytes > 1_048_576 ||
		!Number.isSafeInteger(pendingFrames) ||
		pendingFrames < 1 ||
		pendingFrames > 256
	)
		throw new TypeError("Invalid outbound WebSocket limits");
	const encoder = new TextEncoder();
	const sockets = new Set<WebSocket>();
	let retired = false;
	const driver: WebSocketConnectDriver = {
		retire() {
			if (retired) return;
			retired = true;
			for (const socket of sockets) {
				try {
					socket.close();
				} catch {}
			}
		},
		verify(endpoint: string) {
			if (retired) return false;
			let url: URL;
			try {
				url = new URL(endpoint);
			} catch {
				return false;
			}
			return (
				(url.protocol === "ws:" || url.protocol === "wss:") &&
				url.username === "" &&
				url.password === "" &&
				url.hash === "" &&
				verify(endpoint)
			);
		},
		open(endpoint, context) {
			return new Promise((resolve) => {
				if (retired) {
					resolve({ kind: "closed" });
					return;
				}
				let socket: WebSocket;
				try {
					socket = new WebSocket(endpoint);
				} catch {
					resolve({ kind: "closed" });
					return;
				}
				sockets.add(socket);
				let bound = false;
				let failed = false;
				let settled = false;
				let flushing = false;
				const queue: Frame[] = [];
				const close = () => {
					try {
						socket.close();
					} catch {}
				};
				const fail = () => {
					if (failed) return;
					failed = true;
					queue.length = 0;
					context.failed();
					close();
				};
				const flush = () => {
					if (!bound || flushing || failed) return;
					flushing = true;
					queueMicrotask(() => {
						flushing = false;
						while (queue.length && !failed) {
							const frame = queue.shift();
							if (frame) context.message(frame);
						}
					});
				};
				context.signal.addEventListener("abort", close, { once: true });
				if (context.signal.aborted) close();
				socket.addEventListener("open", () => {
					if (settled) return;
					settled = true;
					resolve({
						kind: "connected",
						transport: {
							async send(frame) {
								try {
									const size =
										typeof frame === "string"
											? encoder.encode(frame).byteLength
											: frame.byteLength;
									if (
										socket.readyState !== WebSocket.OPEN ||
										socket.bufferedAmount + size > frameBytes * pendingFrames
									)
										return "unknown";
									socket.send(
										typeof frame === "string" ? frame : Uint8Array.from(frame),
									);
									return "accepted";
								} catch {
									return "unknown";
								}
							},
							async close(code, reason) {
								try {
									socket.close(code, reason);
									return "accepted";
								} catch {
									return "unknown";
								}
							},
						},
						bind() {
							if (failed || bound || socket.readyState !== WebSocket.OPEN)
								return false;
							bound = true;
							flush();
							return true;
						},
					});
				});
				socket.addEventListener("message", (event) => {
					if (failed) return;
					let frame: Frame;
					if (typeof event.data === "string") {
						if (encoder.encode(event.data).byteLength > frameBytes)
							return fail();
						frame = { tag: "text", val: event.data };
					} else if (
						event.data instanceof ArrayBuffer &&
						event.data.byteLength <= frameBytes
					) {
						frame = { tag: "binary", val: new Uint8Array(event.data) };
					} else return fail();
					if (queue.length >= pendingFrames) return fail();
					queue.push(frame);
					flush();
				});
				socket.addEventListener("error", () => {});
				socket.addEventListener("close", (event) => {
					sockets.delete(socket);
					context.signal.removeEventListener("abort", close);
					if (bound && !failed) {
						while (queue.length) {
							const frame = queue.shift();
							if (frame) context.message(frame);
						}
					}
					if (!settled) {
						settled = true;
						resolve({ kind: "closed" });
					}
					context.closed({
						code: event.code,
						reason: event.reason,
						clean: event.wasClean,
					});
				});
				try {
					socket.binaryType = "arraybuffer";
				} catch {
					fail();
					if (!settled) {
						settled = true;
						resolve({ kind: "unknown" });
					}
				}
			});
		},
	};
	return Object.freeze(driver);
}
