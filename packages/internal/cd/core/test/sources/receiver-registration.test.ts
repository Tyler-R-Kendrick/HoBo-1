import { describe, expect, it } from "vitest";
import type { FeedRequest } from "../../src/ports.js";
import {
	receiveWebhook,
	registerWebhookReceivers,
	safeEqual,
	type WebhookReceiver,
} from "../../src/sources/index.js";

describe("installed webhook receivers", () => {
	it("authenticates a custom receiver before parsing or scheduling", async () => {
		let parsed = 0;
		const adapter: WebhookReceiver = {
			id: "private-forge",
			authenticate: async (headers, _query, _body, secret) =>
				secret.token !== undefined &&
				safeEqual(headers.get("x-proof") ?? "", secret.token),
			keys() {
				parsed++;
				return ["git:example.test/app"];
			},
		};
		const installed = registerWebhookReceivers([adapter]);
		const request: FeedRequest = {
			method: "POST",
			path: "/nudge/private-forge",
			headers: {},
			body: new TextEncoder().encode("{}"),
		};
		const secrets = { resolve: async () => ({ token: "fixture-proof" }) };
		expect(await receiveWebhook(request, secrets)).toMatchObject({
			ok: false,
			status: 404,
		});
		expect(await receiveWebhook(request, secrets, installed)).toMatchObject({
			ok: false,
			status: 401,
		});
		expect(parsed).toBe(0);
		expect(
			await receiveWebhook(
				{ ...request, headers: { "x-proof": "fixture-proof" } },
				secrets,
				installed,
			),
		).toEqual({
			ok: true,
			value: { receiver: "private-forge", keys: ["git:example.test/app"] },
		});
		expect(parsed).toBe(1);
		expect(() => registerWebhookReceivers([adapter, adapter])).toThrow(
			/duplicate/,
		);
	});
});
