import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	type BindleBucketAsyncImports,
	instantiateBindleBucketAsync,
} from "@hobo/runtime-core/bindle-bucket-host";
import { createRivetBindleBucketApplication } from "../src/rivet-bindle-bucket.ts";
import { createRivetBindleBucketMappers } from "../src/rivet-bindle-bucket-mapper.ts";

import { runStorageProbe } from "./rivet-bindle-storage-probe.mts";

await runStorageProbe({
	sourceUrl: import.meta.url,
	kind: "bucket",
	bind: (shared, isActive) =>
		createRivetBindleBucketApplication({
			...shared,
			graph: {
				bindleName: "app",
				applicationName: "web",
				resources: {
					web: {
						name: "web",
						kind: "web",
						declaredAllow: [],
						dependsOn: ["bucket"],
					},
					assets: {
						name: "assets",
						kind: "bucket",
						declaredAllow: ["read", "write"],
						dependsOn: [],
					},
				},
				edges: [{ from: "web", to: "assets" }],
			},
			resourceName: "assets",
			maxInFlight: 2,
			timeoutMs: 5000,
			verifyBucket: isActive,
			application: (bucket, wit) => async (request) => {
				const path = new URL(request.url).pathname;
				if (path === "/ready") return new Response("ready");
				if (path === "/wasm") {
					const directory = process.env.HOBO_BUCKET_COMPONENT_DIR;
					if (!directory) throw new Error("component directory missing");
					const { instantiate } = await import(
						pathToFileURL(join(directory, "probe.js")).href
					);
					const factory = (imports: BindleBucketAsyncImports) =>
						instantiate(
							async (name: string) =>
								WebAssembly.compile(await readFile(join(directory, name))),
							imports,
						);
					const digest = `sha256:${createHash("sha256")
						.update(await readFile(join(directory, "..", "probe.wasm")))
						.digest("hex")}`;
					const component = {
						digest,
						imports: ["hobo:blobstore/store@0.1.0"],
						instantiate: factory,
					};
					const started = await instantiateBindleBucketAsync(wit, {
						component,
						verify: (candidate, host) =>
							candidate.digest === digest &&
							candidate.instantiate === factory &&
							host === wit,
					});
					if (started.status !== "started")
						throw new Error(`component startup ${started.status}`);
					return Response.json({ component: await started.value.run() });
				}
				if (path === "/write") {
					const body = new TextEncoder().encode("hello");
					return Response.json(
						await bucket.write({
							name: "greeting",
							contentType: "text/plain",
							body,
							size: body.length,
							digest: `sha256:${createHash("sha256").update(body).digest("hex")}`,
						}),
					);
				}
				if (path === "/delete")
					return Response.json(await bucket.delete("greeting"));
				const result = await bucket.read("greeting");
				return result.status === "ok"
					? Response.json({
							status: "ok",
							value:
								result.value && new TextDecoder().decode(result.value.body),
						})
					: Response.json(result);
			},
		}),
	validate: (binding, options) => {
		const mapper = createRivetBindleBucketMappers({
			...options,
			application: binding,
		}).web;
		if (!mapper.validate) throw new Error("Missing web mapper validation");
		mapper.validate({
			declaration: {
				name: "web",
				kind: "web",
				stableId: "web:web",
				declaredAllow: [],
				dependsOn: ["bucket"],
				annotations: [],
			},
			entrypoint: binding.application.http.entrypoint,
			requirements: {},
			bindleName: "app",
			dependencyDeclarations: {
				assets: {
					name: "assets",
					kind: "bucket",
					stableId: "bucket:assets",
					declaredAllow: ["read", "write"],
					dependsOn: [],
					annotations: [],
				},
			},
		});
	},
});
