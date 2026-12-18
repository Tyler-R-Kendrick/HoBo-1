import {
	bindleCloudflareWorker,
	type CloudflareEnvironment,
} from "../../src/cloudflare-runtime.js";
import { application } from "./cloudflare-notification-app.js";

export default {
	fetch(request: Request, env: CloudflareEnvironment) {
		return bindleCloudflareWorker(application, "web", {
			verifyNotification: (claim) =>
				claim.binding === env.HOBO_NOTIFY_mail &&
				new URL(request.url).pathname !== "/deny",
		}).fetch(request, env);
	},
};
