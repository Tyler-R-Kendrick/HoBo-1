import { bindle } from "../../../../../core/bindles/src/bindle.js";
import { sessionReplay } from "../../../../../core/bindles/src/session-replay.js";
import type { BindleRuntimeContext } from "../../../../../core/bindles/src/types.js";
import {
	bindleCloudflareWorker,
	cloudflareBindings,
	withCloudflareEventualKv,
} from "../../src/cloudflare-runtime.js";

export const entrypoint = (context?: BindleRuntimeContext) => async () => {
	const result = await cloudflareBindings(context)
		.kvWit("cache")
		.set("greeting", new TextEncoder().encode("written"));
	if (result.tag !== "ok") return new Response(result.tag, { status: 503 });
	return new Response("ok");
};

const neutral = bindle(
	"kv-app",
	{ require: ["http", "kv-eventual-write"], runtimes: ["javascript"] },
	(builder) => {
		const cache = builder.kv().allow("set");
		const web = builder
			.web(entrypoint)
			.with(sessionReplay({ enabled: false }))
			.dependsOn(cache);
		return { cache, web };
	},
);

export const application = withCloudflareEventualKv(neutral, {
	cache: {
		mode: "write-only",
		grantEpoch: `sha256:${"2".repeat(64)}`,
		namespaceEpoch: `sha256:${"4".repeat(64)}`,
	},
});

export default bindleCloudflareWorker(application, "web");
