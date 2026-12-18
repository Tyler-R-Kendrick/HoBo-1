import type { NotificationPort } from "@hobo/core/notification";
import { createNotificationWitHost } from "@hobo/runtime-core/notification-wit-host";
import {
	type AwsNotificationGrant,
	inspectAwsNotificationPublisher,
} from "./aws-notification.js";

export function createAwsNotificationWitHost(options: {
	readonly publisher: NotificationPort;
	readonly maxInFlight: number;
	readonly timeoutMs: number;
	readonly verify: (grant: AwsNotificationGrant, attemptId: string) => boolean;
}) {
	const { publisher, maxInFlight, timeoutMs, verify } = options;
	const grant = inspectAwsNotificationPublisher(publisher);
	if (!grant || !(verify instanceof Function))
		throw new TypeError("aws_notification.invalid_wit_binding");
	return createNotificationWitHost(publisher, {
		maxInFlight,
		timeoutMs,
		verify: (attemptId) =>
			inspectAwsNotificationPublisher(publisher) === grant &&
			verify(grant, attemptId),
	});
}
