// oxlint-disable-next-line anti-slop/no-shape-in-symbol-names
import type { DurableObjectShape as RivetDurableLifecycle } from "@alchemy.run/rivet";
import type { createWebSocketComponentCallbacks } from "@hobo/runtime-core/websocket-component-callbacks";
import type { createWebSocketWitHost } from "@hobo/runtime-core/websocket-wit-host";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { bindRivetWebSocketCallbacks } from "./rivet-websocket-component.js";

type Host = ReturnType<typeof createWebSocketWitHost>;
type Callbacks = ReturnType<typeof createWebSocketComponentCallbacks>;
type Binding = ReturnType<typeof bindRivetWebSocketCallbacks>;
type Admission = Effect.Success<ReturnType<Binding["accept"]>>;
type Callback = Effect.Success<ReturnType<Binding["message"]>>;

export type RivetWebSocketObservation =
	| {
			readonly event: "admission";
			readonly outcome: {
				readonly kind: Admission["admission"]["result"]["kind"] | "not-upgrade";
			};
	  }
	| {
			readonly event: "open" | "message" | "close";
			readonly outcome: Callback;
	  };

export function createRivetWebSocketDurableHandlers(
	host: Host,
	callbacks: Callbacks,
	options: {
		readonly nextConnection: () => {
			readonly id: string;
			readonly metadata: Parameters<Callbacks["onOpen"]>[1];
		};
		readonly observe: (observation: RivetWebSocketObservation) => void;
	},
) {
	const sockets = bindRivetWebSocketCallbacks(host, callbacks);
	const { nextConnection, observe: report } = options;
	const observe = (observation: RivetWebSocketObservation) =>
		Effect.sync(() => report(observation));
	const closeFailed = (outcome: Callback): readonly [number, string] =>
		outcome.tag === "unknown"
			? ([1011, "callback outcome unknown"] as const)
			: ([1008, "callback rejected"] as const);
	return {
		fetch: Effect.gen(function* () {
			const request = yield* HttpServerRequest.HttpServerRequest;
			if (request.headers.upgrade?.toLowerCase() !== "websocket") {
				yield* observe({
					event: "admission",
					outcome: { kind: "not-upgrade" },
				});
				return HttpServerResponse.empty({ status: 426 });
			}
			const { id, metadata } = yield* Effect.sync(nextConnection);
			const accepted = yield* sockets.accept(id, metadata);
			const { admission } = accepted;
			if (admission.result.kind === "unknown" && "socket" in admission)
				yield* admission.socket.close(1011, "admission outcome unknown");
			if (
				admission.result.kind === "attached" &&
				"socket" in admission &&
				accepted.callback?.tag !== "handled"
			) {
				const outcome = accepted.callback ?? ({ tag: "unknown" } as const);
				yield* admission.socket.close(...closeFailed(outcome));
			}
			yield* observe({
				event: "admission",
				outcome: { kind: admission.result.kind },
			});
			if (accepted.callback)
				yield* observe({ event: "open", outcome: accepted.callback });
			return admission.response;
		}),
		webSocketMessage: (socket, message) =>
			Effect.gen(function* () {
				const outcome = yield* sockets.message(socket, message);
				if (outcome.tag !== "handled")
					yield* socket.close(...closeFailed(outcome));
				yield* observe({ event: "message", outcome });
			}),
		webSocketClose: (socket, code, reason, clean) =>
			Effect.gen(function* () {
				const outcome = yield* sockets.close(socket, { code, reason, clean });
				yield* observe({ event: "close", outcome });
			}),
		webSocketError: (socket) =>
			Effect.gen(function* () {
				const outcome = yield* sockets.close(socket, {
					code: 1006,
					reason: "",
					clean: false,
				});
				yield* observe({ event: "close", outcome });
			}),
	} satisfies RivetDurableLifecycle;
}
