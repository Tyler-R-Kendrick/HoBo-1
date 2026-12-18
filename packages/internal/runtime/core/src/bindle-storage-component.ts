import { types } from "node:util";
/* oxlint-disable anti-slop/no-runtime-typeof */
import {
	DURABLE_MESSAGING_WIT_INTERFACE,
	DURABLE_QUEUE_WIT_INTERFACE,
} from "@hobo/core";
import {
	JOB_WIT_ALIAS,
	JOB_WIT_INTERFACE,
	type JobAsyncImports,
	type JobWitHost,
} from "@hobo/runtime-wit/host/job";
import {
	NOTIFICATION_WIT_ALIAS,
	NOTIFICATION_WIT_INTERFACE,
	type NotificationAsyncImports,
	type NotificationWitHost,
} from "@hobo/runtime-wit/host/notification";
import {
	SCHEDULER_WIT_ALIAS,
	SCHEDULER_WIT_INTERFACE,
	type SchedulerAsyncImports,
	type SchedulerWitHost,
} from "@hobo/runtime-wit/host/scheduler";
import {
	type AsyncComponentStart,
	startAsyncComponentSet,
} from "./bindle-async-component.js";
import {
	type AsyncBucketWitHost,
	BINDLE_BUCKET_WIT_INTERFACE,
	type BindleBucketAsyncImports,
} from "./bindle-bucket-host.js";
import {
	type AsyncKvWitHost,
	BINDLE_KV_WIT_INTERFACE,
	type BindleKvAsyncImports,
} from "./bindle-kv-host.js";
import type { BindleQueueAsyncImports } from "./bindle-queue-component.js";
import {
	type BindleWebSocketAsyncImports,
	WEBSOCKET_WIT_ALIAS,
	WEBSOCKET_WIT_INTERFACE,
} from "./bindle-websocket-component.js";
import type {
	DurableMessagingAsyncImports,
	DurableMessagingWitHost,
} from "./durable-messaging-host.js";
import type { DurableQueueWitHost } from "./durable-queue-host.js";
import type { WebSocketWitHost } from "./websocket-wit-host.js";

export type BindleStorageAsyncImports = BindleKvAsyncImports &
	BindleBucketAsyncImports;
export interface BindleStorageAsyncComponent<T> {
	readonly digest: string;
	readonly imports: readonly string[];
	readonly instantiate: (imports: BindleStorageAsyncImports) => T | Promise<T>;
}
export interface BindleStorageAsyncHosts {
	readonly kv: AsyncKvWitHost;
	readonly bucket: AsyncBucketWitHost;
}

export function instantiateBindleStorageAsync<T>(
	kv: AsyncKvWitHost,
	bucket: AsyncBucketWitHost,
	options: {
		readonly component: BindleStorageAsyncComponent<T>;
		readonly verify: (
			component: BindleStorageAsyncComponent<T>,
			hosts: BindleStorageAsyncHosts,
		) => boolean;
		readonly timeoutMs?: number;
	},
): Promise<AsyncComponentStart<T>> {
	const hosts = Object.freeze({ kv, bucket });
	return startAsyncComponentSet(
		hosts,
		options,
		[
			{
				host: kv,
				interfaceName: BINDLE_KV_WIT_INTERFACE,
				alias: "hobo:keyvalue/store",
			},
			{
				host: bucket,
				interfaceName: BINDLE_BUCKET_WIT_INTERFACE,
				alias: "hobo:blobstore/store",
			},
		],
		"bindle_storage",
	);
}

export type BindleStorageQueueAsyncImports = BindleStorageAsyncImports &
	BindleQueueAsyncImports;
export interface BindleStorageQueueAsyncComponent<T> {
	readonly digest: string;
	readonly imports: readonly string[];
	readonly instantiate: (
		imports: BindleStorageQueueAsyncImports,
	) => T | Promise<T>;
}
export interface BindleStorageQueueAsyncHosts extends BindleStorageAsyncHosts {
	readonly queue: DurableQueueWitHost;
}
export function instantiateBindleStorageQueueAsync<T>(
	kv: AsyncKvWitHost,
	bucket: AsyncBucketWitHost,
	queue: DurableQueueWitHost,
	options: {
		readonly component: BindleStorageQueueAsyncComponent<T>;
		readonly verify: (
			component: BindleStorageQueueAsyncComponent<T>,
			hosts: BindleStorageQueueAsyncHosts,
		) => boolean;
		readonly timeoutMs?: number;
	},
): Promise<AsyncComponentStart<T>> {
	const hosts = Object.freeze({ kv, bucket, queue });
	return startAsyncComponentSet(
		hosts,
		options,
		[
			{
				host: kv,
				interfaceName: BINDLE_KV_WIT_INTERFACE,
				alias: "hobo:keyvalue/store",
			},
			{
				host: bucket,
				interfaceName: BINDLE_BUCKET_WIT_INTERFACE,
				alias: "hobo:blobstore/store",
			},
			{
				host: queue,
				interfaceName: DURABLE_QUEUE_WIT_INTERFACE,
				alias: "hobo:queue/queue",
			},
		],
		"bindle_storage_queue",
	);
}

export type BindleMessagingStorageAsyncImports =
	BindleStorageQueueAsyncImports & DurableMessagingAsyncImports;
export interface BindleMessagingStorageAsyncComponent<T> {
	readonly digest: string;
	readonly imports: readonly string[];
	readonly instantiate: (
		imports: BindleMessagingStorageAsyncImports,
	) => T | Promise<T>;
}
export interface BindleMessagingStorageAsyncHosts
	extends BindleStorageQueueAsyncHosts {
	readonly topics: DurableMessagingWitHost;
}
export function instantiateBindleMessagingStorageAsync<T>(
	kv: AsyncKvWitHost,
	bucket: AsyncBucketWitHost,
	queue: DurableQueueWitHost,
	topics: DurableMessagingWitHost,
	options: {
		readonly component: BindleMessagingStorageAsyncComponent<T>;
		readonly verify: (
			component: BindleMessagingStorageAsyncComponent<T>,
			hosts: BindleMessagingStorageAsyncHosts,
		) => boolean;
		readonly timeoutMs?: number;
	},
): Promise<AsyncComponentStart<T>> {
	const hosts = Object.freeze({ kv, bucket, queue, topics });
	return startAsyncComponentSet(
		hosts,
		options,
		[
			{
				host: kv,
				interfaceName: BINDLE_KV_WIT_INTERFACE,
				alias: "hobo:keyvalue/store",
			},
			{
				host: bucket,
				interfaceName: BINDLE_BUCKET_WIT_INTERFACE,
				alias: "hobo:blobstore/store",
			},
			{
				host: queue,
				interfaceName: DURABLE_QUEUE_WIT_INTERFACE,
				alias: "hobo:queue/queue",
			},
			{
				host: topics,
				interfaceName: DURABLE_MESSAGING_WIT_INTERFACE,
				alias: "hobo:durable-messaging/messaging",
			},
		],
		"bindle_messaging_storage",
	);
}

export interface BindleAsyncHosts {
	readonly kv?: AsyncKvWitHost;
	readonly bucket?: AsyncBucketWitHost;
	readonly queue?: DurableQueueWitHost;
	readonly topics?: DurableMessagingWitHost;
	readonly websocket?: WebSocketWitHost;
	readonly job?: JobWitHost;
	readonly notification?: NotificationWitHost;
	readonly scheduler?: SchedulerWitHost;
}

export type BindleAsyncImports<H extends BindleAsyncHosts> = (H extends {
	readonly kv: AsyncKvWitHost;
}
	? BindleKvAsyncImports
	: unknown) &
	(H extends { readonly bucket: AsyncBucketWitHost }
		? BindleBucketAsyncImports
		: unknown) &
	(H extends { readonly queue: DurableQueueWitHost }
		? BindleQueueAsyncImports
		: unknown) &
	(H extends { readonly topics: DurableMessagingWitHost }
		? DurableMessagingAsyncImports
		: unknown) &
	(H extends { readonly websocket: WebSocketWitHost }
		? BindleWebSocketAsyncImports
		: unknown) &
	(H extends { readonly job: JobWitHost } ? JobAsyncImports : unknown) &
	(H extends { readonly notification: NotificationWitHost }
		? NotificationAsyncImports
		: unknown) &
	(H extends { readonly scheduler: SchedulerWitHost }
		? SchedulerAsyncImports
		: unknown);

export function instantiateBindleAsync<T, H extends BindleAsyncHosts>(
	hosts: H,
	options: {
		readonly component: {
			readonly digest: string;
			readonly imports: readonly string[];
			readonly instantiate: (imports: BindleAsyncImports<H>) => T | Promise<T>;
		};
		readonly verify: (
			component: {
				readonly digest: string;
				readonly imports: readonly string[];
				readonly instantiate: (
					imports: BindleAsyncImports<H>,
				) => T | Promise<T>;
			},
			hosts: Readonly<H>,
		) => boolean;
		readonly timeoutMs?: number;
	},
): Promise<AsyncComponentStart<T>> {
	return instantiateBindleAsyncSelection(hosts, options);
}

async function instantiateBindleAsyncSelection<T, H extends BindleAsyncHosts>(
	hosts: H,
	options: {
		readonly component: {
			readonly digest: string;
			readonly imports: readonly string[];
			readonly instantiate: (imports: BindleAsyncImports<H>) => T | Promise<T>;
		};
		readonly verify: (
			component: {
				readonly digest: string;
				readonly imports: readonly string[];
				readonly instantiate: (
					imports: BindleAsyncImports<H>,
				) => T | Promise<T>;
			},
			hosts: Readonly<H>,
		) => boolean;
		readonly timeoutMs?: number;
	},
): Promise<AsyncComponentStart<T>> {
	const prefix = "bindle_async";
	const definitions = [
		{
			key: "kv",
			interfaceName: BINDLE_KV_WIT_INTERFACE,
			alias: "hobo:keyvalue/store",
		},
		{
			key: "bucket",
			interfaceName: BINDLE_BUCKET_WIT_INTERFACE,
			alias: "hobo:blobstore/store",
		},
		{
			key: "queue",
			interfaceName: DURABLE_QUEUE_WIT_INTERFACE,
			alias: "hobo:queue/queue",
		},
		{
			key: "topics",
			interfaceName: DURABLE_MESSAGING_WIT_INTERFACE,
			alias: "hobo:durable-messaging/messaging",
		},
		{
			key: "websocket",
			interfaceName: WEBSOCKET_WIT_INTERFACE,
			alias: WEBSOCKET_WIT_ALIAS,
		},
		{ key: "job", interfaceName: JOB_WIT_INTERFACE, alias: JOB_WIT_ALIAS },
		{
			key: "notification",
			interfaceName: NOTIFICATION_WIT_INTERFACE,
			alias: NOTIFICATION_WIT_ALIAS,
		},
		{
			key: "scheduler",
			interfaceName: SCHEDULER_WIT_INTERFACE,
			alias: SCHEDULER_WIT_ALIAS,
		},
	] as const;
	if (typeof hosts !== "object" || hosts === null || types.isProxy(hosts))
		throw new TypeError(`${prefix}.invalid_component`);
	const captured = Object.create(null) as BindleAsyncHosts;
	const bindings: { host: object; interfaceName: string; alias: string }[] = [];
	for (const key of Reflect.ownKeys(hosts)) {
		const definition = definitions.find((entry) => entry.key === key);
		const field = Object.getOwnPropertyDescriptor(hosts, key);
		if (
			!definition ||
			!field?.enumerable ||
			!Object.hasOwn(field, "value") ||
			typeof field.value !== "object" ||
			field.value === null ||
			types.isProxy(field.value)
		)
			throw new TypeError(`${prefix}.invalid_component`);
		Object.defineProperty(captured, definition.key, {
			value: field.value,
			enumerable: true,
		});
		bindings.push({
			host: field.value,
			interfaceName: definition.interfaceName,
			alias: definition.alias,
		});
	}
	Object.freeze(captured);
	return startAsyncComponentSet(
		captured as Readonly<H>,
		options,
		bindings,
		prefix,
	);
}
