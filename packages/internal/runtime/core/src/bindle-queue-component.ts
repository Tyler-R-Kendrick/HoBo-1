import { DURABLE_QUEUE_WIT_INTERFACE } from "@hobo/core";
import {
	type AsyncComponentStart,
	startAsyncComponent,
} from "./bindle-async-component.js";
import type { DurableQueueWitHost } from "./durable-queue-host.js";

const queueAlias = "hobo:queue/queue";
export type BindleQueueAsyncImports = Readonly<{
	readonly [DURABLE_QUEUE_WIT_INTERFACE]: DurableQueueWitHost;
	readonly [queueAlias]: DurableQueueWitHost;
}>;
export interface BindleQueueAsyncComponent<T> {
	readonly digest: string;
	readonly imports: readonly string[];
	readonly instantiate: (imports: BindleQueueAsyncImports) => T | Promise<T>;
}
export function instantiateBindleQueueAsync<T>(
	host: DurableQueueWitHost,
	options: {
		readonly component: BindleQueueAsyncComponent<T>;
		readonly verify: (
			component: BindleQueueAsyncComponent<T>,
			host: DurableQueueWitHost,
		) => boolean;
		readonly timeoutMs?: number;
	},
): Promise<AsyncComponentStart<T>> {
	return startAsyncComponent(host, options, {
		interfaceName: DURABLE_QUEUE_WIT_INTERFACE,
		alias: queueAlias,
		errorPrefix: "bindle_queue",
	});
}
