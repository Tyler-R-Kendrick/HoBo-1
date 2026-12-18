import {
	type AsyncComponentStart,
	startAsyncComponent,
} from "./bindle-async-component.js";
import type { WebSocketWitHost } from "./websocket-wit-host.js";

export const WEBSOCKET_WIT_INTERFACE = "hobo:websocket/sockets@0.1.0";
export const WEBSOCKET_WIT_ALIAS = "hobo:websocket/sockets";
export type BindleWebSocketAsyncImports = Readonly<{
	readonly [WEBSOCKET_WIT_INTERFACE]: WebSocketWitHost;
	readonly [WEBSOCKET_WIT_ALIAS]: WebSocketWitHost;
}>;
export interface BindleWebSocketAsyncComponent<T> {
	readonly digest: string;
	readonly imports: readonly string[];
	readonly instantiate: (
		imports: BindleWebSocketAsyncImports,
	) => T | Promise<T>;
}
export function instantiateBindleWebSocketAsync<T>(
	host: WebSocketWitHost,
	options: {
		readonly component: BindleWebSocketAsyncComponent<T>;
		readonly verify: (
			component: BindleWebSocketAsyncComponent<T>,
			host: WebSocketWitHost,
		) => boolean;
		readonly timeoutMs?: number;
	},
): Promise<AsyncComponentStart<T>> {
	return startAsyncComponent(host, options, {
		interfaceName: WEBSOCKET_WIT_INTERFACE,
		alias: WEBSOCKET_WIT_ALIAS,
		errorPrefix: "bindle_websocket",
	});
}
