import { parseTenantId } from "@hobo/core";
import { describe, expect, it } from "vitest";
import { createRoute53DnsProvider } from "../src/route53.js";

const tenant = parseTenantId("acme");
const zone = "example.test";
const options = {
	accessKeyId: "fixture",
	secretAccessKey: "fixture",
	allowUnsigned: true,
	hostedZoneId: "ZEXAMPLE",
	offlineCache: true,
};

describe("Route53 offline recovery follows the failure boundary", () => {
	it("preserves HTTP status even when the response detail contains (0)", async () => {
		const provider = createRoute53DnsProvider({
			...options,
			fetchImpl: async () => new Response("Denied (0)", { status: 403 }),
		});
		await expect(provider.list(tenant, zone)).rejects.toMatchObject({
			code: "ROUTE53_HTTP_FAILURE",
			status: 403,
		});
	});

	it("propagates signing and response stream failures", async () => {
		const failure = new Error("unavailable");
		const unsigned = createRoute53DnsProvider({
			...options,
			signRequest: async () => {
				throw failure;
			},
			fetchImpl: async () => new Response(),
		});
		await expect(unsigned.list(tenant, zone)).rejects.toBe(failure);

		const interrupted = createRoute53DnsProvider({
			...options,
			fetchImpl: async () =>
				new Response(
					new ReadableStream({
						start(controller) {
							controller.error(failure);
						},
					}),
				),
		});
		await expect(interrupted.list(tenant, zone)).rejects.toBe(failure);
	});

	it("recovers a transport failure even if its text resembles an HTTP error", async () => {
		const provider = createRoute53DnsProvider({
			...options,
			fetchImpl: async () => {
				throw new Error("connection failed (123)");
			},
		});
		await expect(provider.list(tenant, zone)).resolves.toEqual([]);
	});
});
