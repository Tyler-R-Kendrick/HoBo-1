/* oxlint-disable anti-slop/no-runtime-typeof */
import { types } from "node:util";
import {
	type AsyncComponentStart,
	claimStartedAsyncComponent,
	isStartedAsyncComponentForHost,
	retireStartedAsyncComponent,
} from "./bindle-async-component.js";
import {
	type BindleWebSocketAsyncComponent,
	instantiateBindleWebSocketAsync,
} from "./bindle-websocket-component.js";
import {
	assertWebSocketCallbackLimits,
	createWebSocketComponentCallbacks,
	hasWebSocketComponentCallbacks,
	type WebSocketCallbackLimits,
	type WebSocketComponentHandler,
} from "./websocket-component-callbacks.js";
import type { createWebSocketWitHost } from "./websocket-wit-host.js";

type Host = ReturnType<typeof createWebSocketWitHost>;
const handlerName = "hobo:websocket/handler@0.1.0";

export async function instantiateBindleWebSocketApplication(
	host: Host,
	options: {
		readonly component: BindleWebSocketAsyncComponent<unknown>;
		readonly verify: (
			component: BindleWebSocketAsyncComponent<unknown>,
			host: Host["wit"],
		) => boolean;
		readonly timeoutMs?: number;
		readonly callbacks: WebSocketCallbackLimits;
	},
) {
	const callbackLimits = Object.freeze({ ...options.callbacks });
	assertWebSocketCallbackLimits(callbackLimits);
	if (hasWebSocketComponentCallbacks(host)) return { status: "busy" } as const;
	const start = await instantiateBindleWebSocketAsync(host.wit, {
		component: options.component,
		verify: options.verify,
		timeoutMs: options.timeoutMs ?? 30_000,
	});
	return bindStartedWebSocketApplication(host, start, callbackLimits);
}

export function bindStartedWebSocketApplication(
	host: Host,
	start: AsyncComponentStart<unknown>,
	limits: WebSocketCallbackLimits,
) {
	const callbackLimits = Object.freeze({ ...limits });
	assertWebSocketCallbackLimits(callbackLimits);
	if (start.status !== "started") return start;
	if (hasWebSocketComponentCallbacks(host)) return { status: "busy" } as const;
	if (!isStartedAsyncComponentForHost(start, host.wit))
		return { status: "unverified-start" } as const;
	const value = start.value;
	if (typeof value !== "object" || value === null || types.isProxy(value)) {
		retireStartedAsyncComponent(start);
		return { status: "invalid-handler" } as const;
	}
	const canonical = Object.getOwnPropertyDescriptor(value, handlerName);
	const alias = Object.getOwnPropertyDescriptor(value, "handler");
	if (
		(canonical !== undefined && !Object.hasOwn(canonical, "value")) ||
		(alias !== undefined && !Object.hasOwn(alias, "value")) ||
		(canonical !== undefined &&
			alias !== undefined &&
			canonical.value !== alias.value)
	) {
		retireStartedAsyncComponent(start);
		return { status: "invalid-handler" } as const;
	}
	const handler: WebSocketComponentHandler = canonical?.value ?? alias?.value;
	if (!claimStartedAsyncComponent(start, host.wit))
		return { status: "busy" } as const;
	if (
		!host.linkRetirement(
			() => retireStartedAsyncComponent(start),
			() => isStartedAsyncComponentForHost(start, host.wit),
		)
	) {
		retireStartedAsyncComponent(start);
		return { status: "unknown" } as const;
	}
	try {
		const callbacks = createWebSocketComponentCallbacks(
			host,
			handler,
			callbackLimits,
		);
		return { status: "started", handler, callbacks } as const;
	} catch {
		retireStartedAsyncComponent(start);
		return { status: "invalid-handler" } as const;
	}
}
