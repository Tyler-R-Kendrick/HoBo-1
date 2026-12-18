import { bindle } from "../../../../../core/bindles/src/bindle.js";
import { sessionReplay } from "../../../../../core/bindles/src/session-replay.js";
import type { BindleRuntimeContext } from "../../../../../core/bindles/src/types.js";
import {
	bindleCloudflareWorker,
	cloudflareBindings,
	withCloudflareR2,
} from "../../src/cloudflare-runtime.js";

export const grant = {
	grantEpoch: `sha256:${"1".repeat(64)}`,
	bucketEpoch: `sha256:${"2".repeat(64)}`,
};
export const entrypoint = (context?: BindleRuntimeContext) => async () => {
	const scope = cloudflareBindings(context).bucketComponentScope("assets", {
		maxInFlight: 2,
		timeoutMs: 10_000,
		verify: () => true,
	});
	try {
		const value = await scope.wit.read("hello");
		if (value.tag !== "ok") return new Response(value.val, { status: 503 });
		return new Response(
			value.val === undefined
				? "missing"
				: new TextDecoder().decode(value.val.body),
		);
	} finally {
		scope.revoke();
	}
};
export const neutralApplication = bindle(
	"r2-app",
	{ require: ["http", "blob-bounded-objects"], runtimes: ["javascript"] },
	(b) => {
		const assets = b.bucket().allow("read");
		const web = b
			.web(entrypoint)
			.with(sessionReplay({ enabled: false }))
			.dependsOn(assets);
		return { assets, web };
	},
);
export const application = withCloudflareR2(neutralApplication, {
	assets: grant,
});
export default bindleCloudflareWorker(application, "web");
