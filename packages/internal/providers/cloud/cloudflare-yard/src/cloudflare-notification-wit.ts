import type { NotificationPort } from "@hobo/core/notification";
import {
	createNotificationWitHost,
	type NotificationWitHost,
} from "@hobo/runtime-core/notification-wit-host";
import { inspectCloudflareNotificationPublisher } from "./cloudflare-notification.js";

export type CloudflareNotificationWitHost = NotificationWitHost;

export function createCloudflareNotificationWitHost(
	publisher: NotificationPort,
	current: () => boolean = () => true,
): CloudflareNotificationWitHost {
	if (inspectCloudflareNotificationPublisher(publisher) === undefined)
		throw new TypeError("cloudflare_notification.invalid_wit_binding");
	return createNotificationWitHost(publisher, {
		maxInFlight: 32,
		timeoutMs: 10_000,
		verify: current,
	});
}
