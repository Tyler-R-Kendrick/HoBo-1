import {
	BINDLE_BUCKET_WIT_INTERFACE,
	type BindleBucketAsyncImports,
	instantiateBindleBucketAsync,
} from "@hobo/runtime-core/bindle-bucket-host";
import { bindle } from "../../../../../core/bindles/src/bindle.js";
import { sessionReplay } from "../../../../../core/bindles/src/session-replay.js";
import {
	bindleCloudflareWorker,
	cloudflareBindings,
	withCloudflareR2,
} from "../../src/cloudflare-runtime.js";

export function createProbe(
	instantiate: (
		load: (name: string) => WebAssembly.Module,
		imports: BindleBucketAsyncImports,
	) => Promise<{ run(): Promise<string> }>,
	modules: Readonly<Record<string, WebAssembly.Module>>,
	digest: string,
) {
	const definition = bindle("r2-app", (b) => {
		const assets = b.bucket().allow("read", "write");
		const web = b
			.web((context) => async () => {
				const scope = cloudflareBindings(context).bucketComponentScope(
					"assets",
					{
						maxInFlight: 2,
						timeoutMs: 10_000,
						verify: () => true,
					},
				);
				try {
					const factory = (imports: BindleBucketAsyncImports) =>
						instantiate((name) => {
							const module = modules[name];
							if (!module) throw new Error(`missing core module: ${name}`);
							return module;
						}, imports);
					const component = {
						digest,
						imports: [BINDLE_BUCKET_WIT_INTERFACE],
						instantiate: factory,
					};
					const started = await instantiateBindleBucketAsync(scope.wit, {
						component,
						verify: (candidate, host) =>
							candidate.digest === digest &&
							candidate.instantiate === factory &&
							host === scope.wit,
					});
					if (started.status !== "started")
						throw new Error(`component startup: ${started.status}`);
					return new Response(await started.value.run());
				} finally {
					scope.revoke();
				}
			})
			.with(sessionReplay({ enabled: false }))
			.dependsOn(assets);
		return { assets, web };
	});
	return bindleCloudflareWorker(
		withCloudflareR2(definition, {
			assets: {
				grantEpoch: `sha256:${"1".repeat(64)}`,
				bucketEpoch: `sha256:${"2".repeat(64)}`,
			},
		}),
		"web",
	);
}
