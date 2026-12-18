import { expect, it } from "vitest";
import { workerModuleSource } from "./worker-module-source.js";
import { createWorkerd } from "./workerd.js";

it("submits the provider's scoped notification through the workerd email simulator", async () => {
	const entry = `import { createCloudflareNotificationPublisher } from './cloudflare-notification.js';
	export default { async fetch(request, env) {
		const grant = { sender: 'sender@example.com', recipient: 'recipient@example.com', defaultSubject: 'Notice', grantEpoch: 'sha256:' + 'a'.repeat(64), resourceEpoch: 'sha256:' + 'b'.repeat(64) };
		const publisher = createCloudflareNotificationPublisher({ grant, binding: env.MAIL, verify: (actual, binding) => binding === env.MAIL && actual.sender === grant.sender && actual.recipient === grant.recipient });
		return Response.json(await publisher.send({ attemptId: 'abcdefghijklmnop', body: 'body', subject: 'hello' }));
	} }`;
	const workerd = createWorkerd({
		compatibilityDate: "2026-01-01",
		email: {
			send_email: [
				{
					name: "MAIL",
					allowed_sender_addresses: ["sender@example.com"],
					destination_address: "recipient@example.com",
				},
			],
		},
		modules: [
			{ type: "ESModule", path: "app.js", contents: entry },
			...[
				"cloudflare-notification",
				"cloudflare-native-await",
				"cloudflare-native-promise",
				"cloudflare-capacity",
				"worker-boundary",
				"async-boundary",
				"code-unit-order",
			].map((name) => ({
				type: "ESModule" as const,
				path: `${name}.js`,
				contents: workerModuleSource(name),
			})),
		],
	});
	try {
		const response = await workerd.dispatchFetch("http://localhost/");
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			status: "accepted",
			attemptId: "abcdefghijklmnop",
			receipt: expect.any(String),
		});
	} finally {
		await workerd.dispose();
	}
});
