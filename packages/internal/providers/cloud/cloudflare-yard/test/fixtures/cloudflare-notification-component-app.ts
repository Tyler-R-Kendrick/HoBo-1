import {
	instantiateNotificationAsync,
	NOTIFICATION_WIT_INTERFACE,
	type NotificationAsyncImports,
} from "@hobo/runtime-core/notification-wit-host";
import { bindle } from "../../../../../core/bindles/src/bindle.js";
import { sessionReplay } from "../../../../../core/bindles/src/session-replay.js";
import { withCloudflareEmailNotification } from "../../src/cloudflare-notification-mapper.js";
import {
	bindleCloudflareWorker,
	type CloudflareEnvironment,
	cloudflareBindings,
} from "../../src/cloudflare-runtime.js";

export function createProbe(
	instantiate: (
		load: (name: string) => WebAssembly.Module,
		imports: NotificationAsyncImports,
	) => Promise<{ run(): Promise<string> }>,
	modules: Readonly<Record<string, WebAssembly.Module>>,
	digest: string,
) {
	const definition = bindle("notify-app", (b) => {
		const mail = b.notify().allow("send");
		const web = b
			.web((context) => async () => {
				const host = cloudflareBindings(context).notificationWit("mail");
				const factory = (imports: NotificationAsyncImports) =>
					instantiate((name) => {
						const module = modules[name];
						if (!module) throw new Error(`missing core module: ${name}`);
						return module;
					}, imports);
				const component = {
					digest,
					imports: [NOTIFICATION_WIT_INTERFACE],
					instantiate: factory,
				};
				const started = await instantiateNotificationAsync(host, {
					component,
					verify: (candidate, selected) =>
						candidate.digest === digest &&
						candidate.instantiate === factory &&
						selected === host,
				});
				if (started.status !== "started")
					throw new Error(`component startup: ${started.status}`);
				return new Response(await started.value.run());
			})
			.with(sessionReplay({ enabled: false }))
			.dependsOn(mail);
		return { mail, web };
	});
	const application = withCloudflareEmailNotification(
		definition,
		{ mail: true },
		{
			sender: "sender@example.com",
			recipient: "recipient@example.com",
			defaultSubject: "Notice",
			grantEpoch: `sha256:${"a".repeat(64)}`,
			resourceEpoch: `sha256:${"b".repeat(64)}`,
		},
	);
	return {
		fetch(request: Request, env: CloudflareEnvironment) {
			return bindleCloudflareWorker(application, "web", {
				verifyNotification: (claim) =>
					claim.binding === env.HOBO_NOTIFY_mail &&
					claim.bindleName === "notify-app" &&
					claim.applicationName === "web" &&
					claim.resourceName === "mail" &&
					new URL(request.url).pathname !== "/deny",
			}).fetch(request, env);
		},
	};
}
