import { bindle } from "../../../../../core/bindles/src/bindle.js";
import { sessionReplay } from "../../../../../core/bindles/src/session-replay.js";
import {
	bindleCloudflareWorker,
	cloudflareBindings,
} from "../../src/cloudflare-runtime.js";

export const application = bindle("shop", (b) => {
	const catalog = b.external({
		endpoints: { api: "https://catalog.example/v1" },
	});
	return {
		catalog,
		web: b
			.web(
				(context) => () =>
					Response.json(cloudflareBindings(context).external("catalog")),
			)
			.with(sessionReplay({ enabled: false }))
			.dependsOn(catalog),
	};
});

export default bindleCloudflareWorker(application, "web");
