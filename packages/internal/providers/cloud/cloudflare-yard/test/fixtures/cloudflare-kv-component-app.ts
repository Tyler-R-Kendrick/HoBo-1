import {
	BINDLE_KV_WIT_INTERFACE,
	type BindleKvAsyncImports,
	instantiateBindleKvAsync,
} from "@hobo/runtime-core/bindle-kv-host";
import { bindle } from "../../../../../core/bindles/src/bindle.js";
import { sessionReplay } from "../../../../../core/bindles/src/session-replay.js";
import {
	bindleCloudflareWorker,
	cloudflareBindings,
	withCloudflareEventualKv,
} from "../../src/cloudflare-runtime.js";

export function createProbe(
	instantiate: (
		load: (name: string) => WebAssembly.Module,
		imports: BindleKvAsyncImports,
	) => Promise<{ run(): Promise<string> }>,
	modules: Readonly<Record<string, WebAssembly.Module>>,
	digest: string,
) {
	const definition = bindle("kv-app", (b) => {
		const cache = b.kv().allow("set");
		const web = b
			.web((context) => async () => {
				const scope = cloudflareBindings(context).kvComponentScope("cache", {
					maxInFlight: 2,
					timeoutMs: 10_000,
					verify: () => true,
				});
				try {
					const factory = (imports: BindleKvAsyncImports) =>
						instantiate((name) => {
							const module = modules[name];
							if (!module) throw new Error(`missing core module: ${name}`);
							return module;
						}, imports);
					const component = {
						digest,
						imports: [BINDLE_KV_WIT_INTERFACE],
						instantiate: factory,
					};
					const started = await instantiateBindleKvAsync(scope.wit, {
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
			.dependsOn(cache);
		return { cache, web };
	});
	return bindleCloudflareWorker(
		withCloudflareEventualKv(definition, {
			cache: {
				mode: "write-only",
				grantEpoch: `sha256:${"2".repeat(64)}`,
				namespaceEpoch: `sha256:${"4".repeat(64)}`,
			},
		}),
		"web",
	);
}
