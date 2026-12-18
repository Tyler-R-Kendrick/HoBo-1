/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion */
import { describe, expect, it, vi } from "vitest";
import {
	CLOUDFLARE_NATIVE_MAX_OUTSTANDING,
	releaseCloudflareNative,
	reserveCloudflareNative,
} from "../src/cloudflare-capacity.js";
import {
	type CloudflareEmailBinding,
	type CloudflareNotificationGrant,
	createCloudflareNotificationPublisher,
	inspectCloudflareNotificationPublisher,
} from "../src/cloudflare-notification.js";

import { createCloudflareNotificationWitHost } from "../src/cloudflare-notification-wit.js";

const grant = {
	sender: "sender@example.com",
	recipient: "recipient@example.com",
	defaultSubject: "Notice",
	grantEpoch: `sha256:${"a".repeat(64)}`,
	resourceEpoch: `sha256:${"b".repeat(64)}`,
};
const request = {
	attemptId: "abcdefghijklmnop",
	body: "Hello 🌎",
	subject: "News",
};

describe("Cloudflare notification submission", () => {
	it("sends only to the verified sender and recipient and returns the native receipt", async () => {
		const send = vi.fn(async () => ({ messageId: "<abc@example.com>" }));
		const binding = { send };
		const verify = vi.fn(
			(
				actual: CloudflareNotificationGrant,
				actualBinding: CloudflareEmailBinding,
			) =>
				actual === inspectCloudflareNotificationPublisher(publisher) &&
				actualBinding === binding,
		);
		const publisher = createCloudflareNotificationPublisher({
			grant,
			binding,
			verify,
		});
		expect(inspectCloudflareNotificationPublisher(publisher)).toEqual(grant);
		expect(await publisher.send(request)).toEqual({
			status: "accepted",
			attemptId: request.attemptId,
			receipt: "<abc@example.com>",
		});
		expect(send).toHaveBeenCalledOnce();
		expect(verify).toHaveBeenCalledTimes(3);
		expect(send).toHaveBeenCalledWith({
			from: grant.sender,
			to: grant.recipient,
			subject: "News",
			text: request.body,
		});
	});
	it("rejects invalid messages and revoked authority before dispatch", async () => {
		const send = vi.fn(async () => ({ messageId: "id" }));
		const publisher = createCloudflareNotificationPublisher({
			grant,
			binding: { send },
			verify: () => false,
		});
		expect(await publisher.send({ ...request, body: "" })).toEqual({
			status: "rejected",
			code: "invalid-argument",
		});
		expect(await publisher.send(request)).toEqual({
			status: "rejected",
			code: "unauthorized",
		});
		expect(send).not.toHaveBeenCalled();
	});
	it("rechecks authorization after reserving capacity and before sending", async () => {
		const send = vi.fn(async () => ({ messageId: "id" }));
		let checks = 0;
		const publisher = createCloudflareNotificationPublisher({
			grant,
			binding: { send },
			verify: () => ++checks === 1,
		});
		expect(await publisher.send(request)).toEqual({
			status: "rejected",
			code: "unauthorized",
		});
		expect(send).not.toHaveBeenCalled();
	});
	it("reports exhausted capacity before dispatch", async () => {
		const leases: NonNullable<ReturnType<typeof reserveCloudflareNative>>[] =
			[];
		try {
			for (let i = 0; i < CLOUDFLARE_NATIVE_MAX_OUTSTANDING; i++) {
				const lease = reserveCloudflareNative();
				if (!lease) break;
				leases.push(lease);
			}
			expect(leases.length).toBeGreaterThan(0);
			const send = vi.fn(async () => ({ messageId: "id" }));
			const publisher = createCloudflareNotificationPublisher({
				grant,
				binding: { send },
				verify: () => true,
			});
			expect(await publisher.send(request)).toEqual({
				status: "rejected",
				code: "capacity",
			});
			expect(send).not.toHaveBeenCalled();
		} finally {
			for (const lease of leases) releaseCloudflareNative(lease);
		}
	});
	it("reports unknown after an error, missing receipt, or revocation after send", async () => {
		let authorized = true;
		const send = vi.fn(async () => {
			authorized = false;
			return { messageId: "id" };
		});
		const publisher = createCloudflareNotificationPublisher({
			grant,
			binding: { send },
			verify: () => authorized,
		});
		expect(await publisher.send(request)).toEqual({
			status: "unknown",
			attemptId: request.attemptId,
		});
		expect(send).toHaveBeenCalledOnce();
		const missing = createCloudflareNotificationPublisher({
			grant,
			binding: { send: async () => ({ messageId: "" }) },
			verify: () => true,
		});
		expect(await missing.send(request)).toEqual({
			status: "unknown",
			attemptId: request.attemptId,
		});
		const failing = createCloudflareNotificationPublisher({
			grant,
			binding: {
				send: async () => {
					throw new Error("delivery uncertain");
				},
			},
			verify: () => true,
		});
		expect(await failing.send(request)).toEqual({
			status: "unknown",
			attemptId: request.attemptId,
		});
	});
	it("does not invoke accessor values from a message or grant", async () => {
		let reads = 0;
		const send = vi.fn(async () => ({ messageId: "id" }));
		const publisher = createCloudflareNotificationPublisher({
			grant,
			binding: { send },
			verify: () => true,
		});
		expect(
			await publisher.send({
				...request,
				get body() {
					reads++;
					return "body";
				},
			}),
		).toEqual({ status: "rejected", code: "invalid-argument" });
		expect(() =>
			createCloudflareNotificationPublisher({
				grant: {
					...grant,
					get sender() {
						reads++;
						return grant.sender;
					},
				},
				binding: { send },
				verify: () => true,
			}),
		).toThrow("invalid_grant");
		expect(reads).toBe(0);
		expect(send).not.toHaveBeenCalled();
	});
	it("provides the asynchronous WIT interface only for its verified publisher", async () => {
		const send = vi.fn(async () => ({ messageId: "id" }));
		const publisher = createCloudflareNotificationPublisher({
			grant,
			binding: { send },
			verify: () => true,
		});
		const host = createCloudflareNotificationWitHost(publisher);
		expect(
			// oxlint-disable-next-line anti-slop/no-reflect-apply
			await Reflect.apply(host.send, host, [
				{
					attemptId: request.attemptId,
					body: request.body,
					subject: undefined,
				},
			]),
		).toEqual({
			tag: "accepted",
			val: { attemptId: request.attemptId, receipt: "id" },
		});
		expect(send).toHaveBeenCalledWith({
			from: grant.sender,
			to: grant.recipient,
			subject: grant.defaultSubject,
			text: request.body,
		});
		expect(() => createCloudflareNotificationWitHost({ ...publisher })).toThrow(
			"invalid_wit_binding",
		);
	});
	it("rejects asynchronous verifier results without dispatch or unhandled rejection", async () => {
		const send = vi.fn(async () => ({ messageId: "id" }));
		const verify = () => Promise.reject(new Error("authority unavailable"));
		const publisher = createCloudflareNotificationPublisher({
			grant,
			binding: { send },
			verify: verify as never,
		});
		expect(await publisher.send(request)).toEqual({
			status: "rejected",
			code: "unauthorized",
		});
		expect(send).not.toHaveBeenCalled();
		await new Promise<void>((resolve) => setImmediate(resolve));
	});
	it("rejects an invalid WIT request without starting the native binding", async () => {
		const send = vi.fn(async () => ({ messageId: "id" }));
		const publisher = createCloudflareNotificationPublisher({
			grant,
			binding: { send },
			verify: () => true,
		});
		const host = createCloudflareNotificationWitHost(publisher);
		expect(await host.send({ attemptId: request.attemptId, body: "" })).toEqual(
			{ tag: "rejected", val: "invalid-argument" },
		);
		expect(send).not.toHaveBeenCalled();
	});
	it("revokes a notification component host before dispatch", async () => {
		const send = vi.fn(async () => ({ messageId: "id" }));
		const publisher = createCloudflareNotificationPublisher({
			grant,
			binding: { send },
			verify: () => true,
		});
		const host = createCloudflareNotificationWitHost(publisher);
		host.revoke();
		expect(await host.send(request)).toEqual({
			tag: "rejected",
			val: "unauthorized",
		});
		expect(send).not.toHaveBeenCalled();
	});
});
/* oxlint-enable anti-slop/require-safety-comment-for-type-assertion */
