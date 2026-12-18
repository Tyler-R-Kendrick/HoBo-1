import { bindle } from "../../../../../core/bindles/src/bindle.js";
import { cadence } from "../../../../../core/bindles/src/cadence.js";
import { sessionReplay } from "../../../../../core/bindles/src/session-replay.js";
import { bindleCloudflareWorker } from "../../src/cloudflare-runtime.js";

let calls = 0;
const entrypoint = () => async (request: Request) => {
	if (request.method === "POST") calls++;
	return Response.json({ calls });
};
export const application = bindle("shop", (b) => {
	const web = b.web(entrypoint).with(sessionReplay({ enabled: false }));
	return {
		web,
		tick: b.schedule().dependsOn(web).with(cadence("*/15 * * * *")),
	};
});
export const multipleApplication = bindle("shop", (b) => {
	const web = b.web(entrypoint).with(sessionReplay({ enabled: false }));
	return {
		web,
		tick: b.schedule().dependsOn(web).with(cadence("*/15 * * * *")),
		daily: b.schedule().dependsOn(web).with(cadence("0 0 * * *")),
	};
});
export default bindleCloudflareWorker(application, "web");
