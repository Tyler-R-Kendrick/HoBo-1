/* oxlint-disable anti-slop/no-runtime-typeof */
import { types } from "node:util";
import {
	type NotificationPort,
	parseNotificationRequest,
} from "@hobo/core/notification";
import {
	NOTIFICATION_WIT_ALIAS,
	NOTIFICATION_WIT_INTERFACE,
	type NotificationAsyncComponent,
	type NotificationWitHost,
} from "@hobo/runtime-wit/host/notification";
import type * as Wit from "@hobo/runtime-wit/notification";
import {
	type AsyncComponentLifecycle,
	type AsyncComponentStart,
	registerAsyncComponentHost,
	revokeAsyncComponentHost,
	startAsyncComponent,
} from "./bindle-async-component.js";
import { isJsonString } from "./json.js";
import { synchronousResult } from "./synchronous-result.js";
import { createTimedOperationBoundary } from "./timed-operation-boundary.js";

export {
	NOTIFICATION_WIT_ALIAS,
	NOTIFICATION_WIT_INTERFACE,
	type NotificationAsyncComponent,
	type NotificationAsyncImports,
	type NotificationWitHost,
} from "@hobo/runtime-wit/host/notification";

export function instantiateNotificationAsync<T>(
	host: NotificationWitHost,
	options: {
		readonly component: NotificationAsyncComponent<T>;
		readonly verify: (
			component: NotificationAsyncComponent<T>,
			host: NotificationWitHost,
		) => boolean;
		readonly timeoutMs?: number;
	},
): Promise<AsyncComponentStart<T>> {
	return startAsyncComponent(host, options, {
		interfaceName: NOTIFICATION_WIT_INTERFACE,
		alias: NOTIFICATION_WIT_ALIAS,
		errorPrefix: "notification",
	});
}

function requestOf(input: Wit.Request) {
	if (typeof input !== "object" || input === null || types.isProxy(input))
		throw new TypeError("notification.invalid_request");
	const prototype = Object.getPrototypeOf(input);
	if (prototype !== Object.prototype && prototype !== null)
		throw new TypeError("notification.invalid_request");
	const subject = Object.getOwnPropertyDescriptor(input, "subject");
	if (
		!subject ||
		!Object.hasOwn(subject, "value") ||
		subject.value !== undefined
	)
		return parseNotificationRequest(input);
	if (!subject.enumerable) throw new TypeError("notification.invalid_request");
	const normalized = Object.create(prototype);
	for (const key of Reflect.ownKeys(input)) {
		if (key === "subject") continue;
		const field = Object.getOwnPropertyDescriptor(input, key);
		if (!field) throw new TypeError("notification.invalid_request");
		Object.defineProperty(normalized, key, field);
	}
	return parseNotificationRequest(normalized);
}

export function createNotificationWitHost(
	port: NotificationPort,
	options: Readonly<{
		maxInFlight: number;
		timeoutMs: number;
		verify: (attemptId: string) => boolean;
	}>,
): NotificationWitHost {
	const { maxInFlight, timeoutMs, verify } = options;
	const send = port.send;
	if (
		!(send instanceof Function) ||
		!(verify instanceof Function) ||
		!Number.isSafeInteger(maxInFlight) ||
		maxInFlight < 1 ||
		maxInFlight > 128 ||
		!Number.isSafeInteger(timeoutMs) ||
		timeoutMs < 1 ||
		timeoutMs > 60_000
	)
		throw new RangeError("invalid notification host limits");
	const boundary = createTimedOperationBoundary(maxInFlight, timeoutMs);
	let revoked = false;
	let quarantined = false;
	const lifecycle: AsyncComponentLifecycle = {
		available: () => !revoked && !quarantined,
		occupied: boundary.occupied,
		fail: () => {
			revoked = true;
		},
		starting: false,
		unresolved: false,
		deadline: 0,
	};
	const permitted = (id: string) => {
		try {
			if (
				revoked ||
				quarantined ||
				(lifecycle.starting && performance.now() >= lifecycle.deadline) ||
				port.send !== send
			)
				return false;
			const decision: unknown = synchronousResult(verify(id));
			if (
				(typeof decision === "object" && decision !== null) ||
				typeof decision === "function"
			) {
				quarantined = true;
				return false;
			}
			if (
				revoked ||
				quarantined ||
				(lifecycle.starting && performance.now() >= lifecycle.deadline) ||
				port.send !== send
			)
				return false;
			return decision === true;
		} catch {
			return false;
		}
	};
	const unknown = (id: string): Wit.Outcome => ({ tag: "unknown", val: id });
	const host: NotificationWitHost = Object.freeze({
		async send(request: Wit.Request): Promise<Wit.Outcome> {
			let input: ReturnType<typeof parseNotificationRequest>;
			try {
				input = requestOf(request);
			} catch {
				return { tag: "rejected", val: "invalid-argument" };
			}
			const id = input.attemptId;
			if (!permitted(id)) return { tag: "rejected", val: "unauthorized" };
			return boundary.run<Wit.Outcome>(
				{ tag: "rejected", val: "capacity" },
				unknown(id),
				() => {
					if (!permitted(id))
						return Promise.resolve({ tag: "rejected", val: "unauthorized" });
					return Promise.resolve(send.call(port, input)).then(
						(result): Wit.Outcome => {
							try {
								if (!permitted(id)) return unknown(id);
								if (
									result.status === "rejected" &&
									["invalid-argument", "unauthorized", "capacity"].includes(
										result.code,
									)
								)
									return { tag: "rejected", val: result.code };
								if (
									result.status !== "accepted" ||
									result.attemptId !== id ||
									typeof result.receipt !== "string" ||
									result.receipt.length < 1 ||
									result.receipt.length > 256 ||
									!isJsonString(result.receipt) ||
									new TextEncoder().encode(result.receipt).byteLength > 256
								)
									return unknown(id);
								encodeURIComponent(result.receipt);
								return {
									tag: "accepted",
									val: { attemptId: id, receipt: result.receipt },
								};
							} catch {
								return unknown(id);
							}
						},
						() => unknown(id),
					);
				},
			);
		},
		revoke() {
			revoked = true;
			revokeAsyncComponentHost(host);
		},
	});
	registerAsyncComponentHost(host, lifecycle, "notification");
	return host;
}
/* oxlint-enable anti-slop/no-runtime-typeof */
