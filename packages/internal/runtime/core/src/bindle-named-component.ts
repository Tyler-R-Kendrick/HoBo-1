/* oxlint-disable anti-slop/no-runtime-typeof */
import { types } from "node:util";
import type { JobWitHost } from "@hobo/runtime-wit/host/job";
import type { NotificationWitHost } from "@hobo/runtime-wit/host/notification";
import type { SchedulerWitHost } from "@hobo/runtime-wit/host/scheduler";
import {
	type AsyncComponentStart,
	claimStartedAsyncComponent,
	isAsyncComponentHostKind,
	retireStartedAsyncComponent,
	startAsyncComponentSet,
} from "./bindle-async-component.js";
import type { AsyncBucketWitHost } from "./bindle-bucket-host.js";
import type { AsyncKvWitHost } from "./bindle-kv-host.js";
import type { DurableMessagingWitHost } from "./durable-messaging-host.js";
import type { DurableQueueWitHost } from "./durable-queue-host.js";
import type { WebSocketWitHost } from "./websocket-wit-host.js";

export interface NamedBindleHostTypes {
	readonly kv: AsyncKvWitHost;
	readonly bucket: AsyncBucketWitHost;
	readonly queue: DurableQueueWitHost;
	readonly topics: DurableMessagingWitHost;
	readonly websocket: WebSocketWitHost;
	readonly job: JobWitHost;
	readonly notification: NotificationWitHost;
	readonly scheduler: SchedulerWitHost;
}
export type NamedBindleHost = {
	[K in keyof NamedBindleHostTypes]: Readonly<{
		kind: K;
		host: NamedBindleHostTypes[K];
	}>;
}[keyof NamedBindleHostTypes];
export type NamedBindleImports<
	H extends Readonly<Record<string, NamedBindleHost>>,
> = {
	readonly [K in keyof H]: H[K]["host"];
};

export function instantiateNamedBindleAsync<
	T,
	const H extends Readonly<Record<string, NamedBindleHost>>,
>(
	hosts: H,
	options: {
		readonly component: {
			readonly digest: string;
			readonly imports: readonly string[];
			readonly instantiate: (imports: NamedBindleImports<H>) => T | Promise<T>;
		};
		readonly verify: (
			component: {
				readonly digest: string;
				readonly imports: readonly string[];
				readonly instantiate: (
					imports: NamedBindleImports<H>,
				) => T | Promise<T>;
			},
			hosts: Readonly<H>,
		) => boolean;
		readonly timeoutMs?: number;
	},
): Promise<AsyncComponentStart<T>> {
	const prefix = "bindle_named";
	if (typeof hosts !== "object" || hosts === null || types.isProxy(hosts))
		throw new TypeError(`${prefix}.invalid_component`);
	const keys = Reflect.ownKeys(hosts);
	if (keys.length < 1 || keys.length > 64)
		throw new TypeError(`${prefix}.invalid_component`);
	const captured = Object.create(null) as H;
	const bindings: { host: object; interfaceName: string; alias: string }[] = [];
	for (const key of keys) {
		if (
			typeof key !== "string" ||
			key.length > 64 ||
			!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u.test(key)
		)
			throw new TypeError(`${prefix}.invalid_component`);
		const field = Object.getOwnPropertyDescriptor(hosts, key);
		const value = field?.value;
		if (
			!field?.enumerable ||
			!Object.hasOwn(field, "value") ||
			typeof value !== "object" ||
			value === null ||
			types.isProxy(value) ||
			Reflect.ownKeys(value).length !== 2
		)
			throw new TypeError(`${prefix}.invalid_component`);
		const kindField = Object.getOwnPropertyDescriptor(value, "kind");
		const hostField = Object.getOwnPropertyDescriptor(value, "host");
		const kind = kindField?.value;
		const host = hostField?.value;
		if (
			!kindField?.enumerable ||
			!Object.hasOwn(kindField, "value") ||
			!hostField?.enumerable ||
			!Object.hasOwn(hostField, "value") ||
			typeof kind !== "string" ||
			kind.length > 16 ||
			typeof host !== "object" ||
			host === null ||
			types.isProxy(host) ||
			!isAsyncComponentHostKind(host, kind)
		)
			throw new TypeError(`${prefix}.invalid_component`);
		Object.defineProperty(captured, key, {
			value: Object.freeze({ kind, host }),
			enumerable: true,
		});
		bindings.push({ host, interfaceName: key, alias: key });
	}
	Object.freeze(captured);
	return startAsyncComponentSet(captured, options, bindings, prefix, true).then(
		(started) => {
			if (started.status !== "started") return started;
			const first = bindings[0];
			let claimed = false;
			try {
				claimed =
					first !== undefined &&
					claimStartedAsyncComponent(started, first.host);
			} catch {}
			if (!claimed) {
				retireStartedAsyncComponent(started);
				return { status: "unknown" };
			}
			return started;
		},
	);
}

export function retireNamedBindleComponent(
	started: AsyncComponentStart<unknown>,
): void {
	retireStartedAsyncComponent(started);
}
/* oxlint-enable anti-slop/no-runtime-typeof */
