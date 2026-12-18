import { withCloudflareEmailNotification } from "../../src/cloudflare-notification-mapper.js";
import {
	bindleCloudflareWorker,
	cloudflareBindings,
} from "../../src/cloudflare-runtime.js";

const grant = {
	sender: "sender@example.com",
	recipient: "recipient@example.com",
	defaultSubject: "Notice",
	grantEpoch: `sha256:${"a".repeat(64)}`,
	resourceEpoch: `sha256:${"b".repeat(64)}`,
};
const entrypoint =
	(context: Parameters<typeof cloudflareBindings>[0]) => async () =>
		Response.json(
			await cloudflareBindings(context)
				.notification("mail")
				.send({ attemptId: "abcdefghijklmnop", body: "hello" }),
		);
const raw = {
	name: "app",
	requirements: {},
	resources: {
		mail: {
			kind: "notify",
			name: "mail",
			stableId: "notify:mail",
			declaredAllow: ["send"],
			dependsOn: [],
			annotations: [],
		},
		web: {
			kind: "web",
			name: "web",
			stableId: "web:web",
			declaredAllow: [],
			dependsOn: ["notify"],
			annotations: [],
		},
	},
	edges: [{ from: "web", to: "mail" }],
	entrypoint: (name: string) => (name === "web" ? entrypoint : undefined),
};
export const application = withCloudflareEmailNotification(
	raw,
	{ mail: true },
	grant,
);
export default bindleCloudflareWorker(application, "web", {
	verifyNotification: () => true,
});
