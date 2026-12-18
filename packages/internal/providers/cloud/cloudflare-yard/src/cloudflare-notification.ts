/* oxlint-disable anti-slop/no-object-parameters, anti-slop/no-runtime-typeof, anti-slop/no-reflect-apply */
import type {
	NotificationOutcome,
	NotificationPort,
	NotificationRequest,
} from "@hobo/core/notification";
import { awaitCloudflareNative } from "./cloudflare-native-await.js";
import { observeCloudflareNativePromise } from "./cloudflare-native-promise.js";

export function cloudflareNotificationBindingName(name: string): string {
	if (!/^[A-Za-z][A-Za-z0-9_]{0,95}$/u.test(name))
		throw new Error("notification name must be an ASCII binding identifier");
	return `HOBO_NOTIFY_${name}`;
}

export interface CloudflareNotificationGrant {
	readonly sender: string;
	readonly recipient: string;
	readonly defaultSubject: string;
	readonly grantEpoch: string;
	readonly resourceEpoch: string;
}
export interface CloudflareEmailBinding {
	send(message: {
		readonly from: string;
		readonly to: string;
		readonly subject: string;
		readonly text: string;
	}): Promise<{ readonly messageId: string }>;
}
const fields = [
	"sender",
	"recipient",
	"defaultSubject",
	"grantEpoch",
	"resourceEpoch",
] as const;
const address = /^[^\s@]{1,64}@[^\s@]{1,189}$/u;
const epoch = /^sha256:[a-f0-9]{64}$/u;
const subject = /^[\x20-\x7e]{1,100}$/u;
const attempt = /^[A-Za-z0-9_-]{16,64}$/u;
const receipt = /^[\x21-\x7e]{1,200}$/u;
const grantForPublisher = new WeakMap<object, CloudflareNotificationGrant>();

export function inspectCloudflareNotificationPublisher(
	value: object,
): CloudflareNotificationGrant | undefined {
	return grantForPublisher.get(value);
}

export function cloudflareNotificationGrant(
	input: CloudflareNotificationGrant,
): CloudflareNotificationGrant {
	if (
		typeof input !== "object" ||
		input === null ||
		Array.isArray(input) ||
		Object.getOwnPropertySymbols(input).length !== 0 ||
		Object.keys(input).length !== fields.length
	)
		throw new TypeError("cloudflare_notification.invalid_grant");
	const properties = Object.getOwnPropertyDescriptors(input);
	for (const name of fields) {
		const item = properties[name];
		if (
			!item ||
			!("value" in item) ||
			!item.enumerable ||
			typeof item.value !== "string"
		)
			throw new TypeError("cloudflare_notification.invalid_grant");
	}
	const grant = Object.freeze({
		sender: input.sender,
		recipient: input.recipient,
		defaultSubject: input.defaultSubject,
		grantEpoch: input.grantEpoch,
		resourceEpoch: input.resourceEpoch,
	});
	if (
		grant.sender.length > 254 ||
		grant.recipient.length > 254 ||
		!address.test(grant.sender) ||
		!address.test(grant.recipient) ||
		!subject.test(grant.defaultSubject) ||
		!epoch.test(grant.grantEpoch) ||
		!epoch.test(grant.resourceEpoch)
	)
		throw new TypeError("cloudflare_notification.invalid_grant");
	return grant;
}

export function createCloudflareNotificationPublisher(options: {
	readonly grant: CloudflareNotificationGrant;
	readonly binding: CloudflareEmailBinding;
	readonly verify: (
		grant: CloudflareNotificationGrant,
		binding: CloudflareEmailBinding,
	) => boolean;
}): NotificationPort {
	const grant = cloudflareNotificationGrant(options.grant);
	const binding = options.binding;
	if (typeof binding !== "object" || binding === null)
		throw new TypeError("cloudflare_notification.invalid_options");
	const send = binding.send;
	const verify = options.verify;
	if (typeof send !== "function" || typeof verify !== "function")
		throw new TypeError("cloudflare_notification.invalid_options");
	const authorize = () => {
		try {
			const result = verify(grant, binding);
			if (result === true) return true;
			observeCloudflareNativePromise(
				result,
				() => {},
				() => {},
			);
			return false;
		} catch {
			return false;
		}
	};
	const publisher: NotificationPort = Object.freeze({
		async send(input: NotificationRequest): Promise<NotificationOutcome> {
			try {
				if (
					!input ||
					typeof input !== "object" ||
					Array.isArray(input) ||
					Object.getOwnPropertySymbols(input).length !== 0
				)
					return { status: "rejected", code: "invalid-argument" };
				const props = Object.getOwnPropertyDescriptors(input);
				if (
					Object.keys(props).some(
						(key) => !["attemptId", "body", "subject"].includes(key),
					) ||
					Object.keys(props).length < 2 ||
					Object.keys(props).length > 3 ||
					["attemptId", "body"].some(
						(key) => !props[key]?.enumerable || !("value" in props[key]),
					) ||
					(props.subject !== undefined &&
						(!props.subject.enumerable || !("value" in props.subject)))
				)
					return { status: "rejected", code: "invalid-argument" };
				const id = props.attemptId?.value;
				const body = props.body?.value;
				const chosenSubject =
					props.subject === undefined
						? grant.defaultSubject
						: props.subject.value;
				if (
					typeof id !== "string" ||
					!attempt.test(id) ||
					typeof body !== "string" ||
					body.length === 0 ||
					body.length > 65_536 ||
					new TextEncoder().encode(body).length > 65_536 ||
					typeof chosenSubject !== "string" ||
					!subject.test(chosenSubject)
				)
					return { status: "rejected", code: "invalid-argument" };
				try {
					encodeURIComponent(body);
				} catch {
					return { status: "rejected", code: "invalid-argument" };
				}
				if (!authorize()) return { status: "rejected", code: "unauthorized" };
				let dispatched = false;
				let deniedBeforeDispatch = false;
				try {
					const result = await awaitCloudflareNative(async () => {
						if (!authorize()) {
							deniedBeforeDispatch = true;
							throw new Error("notification authorization revoked");
						}
						dispatched = true;
						return Reflect.apply(send, binding, [
							{
								from: grant.sender,
								to: grant.recipient,
								subject: chosenSubject,
								text: body,
							},
						]);
					});
					if (
						!authorize() ||
						!result.value ||
						typeof result.value.messageId !== "string" ||
						!receipt.test(result.value.messageId)
					)
						return { status: "unknown", attemptId: id };
					return {
						status: "accepted",
						attemptId: id,
						receipt: result.value.messageId,
					};
				} catch {
					if (deniedBeforeDispatch)
						return { status: "rejected", code: "unauthorized" };
					if (!dispatched) return { status: "rejected", code: "capacity" };
					return { status: "unknown", attemptId: id };
				}
			} catch {
				return { status: "rejected", code: "invalid-argument" };
			}
		},
	});
	grantForPublisher.set(publisher, grant);
	return publisher;
}
/* oxlint-enable anti-slop/no-object-parameters, anti-slop/no-runtime-typeof, anti-slop/no-reflect-apply */
