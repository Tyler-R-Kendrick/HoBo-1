import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	type BindleKvAsyncImports,
	instantiateBindleKvAsync,
} from "@hobo/runtime-core/bindle-kv-host";
import { createRivetBindleKvApplication } from "../src/rivet-bindle-kv.ts";
import { createRivetBindleKvMappers } from "../src/rivet-bindle-kv-mapper.ts";

import { runStorageProbe } from "./rivet-bindle-storage-probe.mts";

await runStorageProbe({
	sourceUrl: import.meta.url,
	kind: "kv",
	bind: (shared, isActive) =>
		createRivetBindleKvApplication({
			...shared,
			graph: {
				bindleName: "app",
				applicationName: "web",
				resources: {
					web: {
						name: "web",
						kind: "web",
						declaredAllow: [],
						dependsOn: ["kv"],
					},
					settings: {
						name: "settings",
						kind: "kv",
						declaredAllow: ["get", "set"],
						dependsOn: [],
					},
				},
				edges: [{ from: "web", to: "settings" }],
			},
			resourceName: "settings",
			maxInFlight: 2,
			timeoutMs: 5000,
			verifyKv: isActive,
			application: (kv, wit) => async (request) => {
				const path = new URL(request.url).pathname;
				if (path === "/ready") return new Response("ready");
				if (path === "/wasm") {
					const directory = process.env.HOBO_KV_COMPONENT_DIR;
					if (!directory) throw new Error("component directory missing");
					const { instantiate } = await import(
						pathToFileURL(join(directory, "probe.js")).href
					);
					const factory = (imports: BindleKvAsyncImports) =>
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
						imports: ["hobo:keyvalue/store@0.1.0"],
						instantiate: factory,
					};
					const started = await instantiateBindleKvAsync(wit, {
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
				if (path === "/write")
					return Response.json(
						await kv.set("greeting", new TextEncoder().encode("hello")),
					);
				const result = await kv.get("greeting");
				return result.status === "ok"
					? Response.json({
							status: "ok",
							value: result.value && new TextDecoder().decode(result.value),
						})
					: Response.json(result);
			},
		}),
	validate: (binding, options) => {
		const mapper = createRivetBindleKvMappers({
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
				dependsOn: ["kv"],
				annotations: [],
			},
			entrypoint: binding.application.http.entrypoint,
			requirements: {},
			bindleName: "app",
			dependencyDeclarations: {
				settings: {
					name: "settings",
					kind: "kv",
					stableId: "kv:settings",
					declaredAllow: ["get", "set"],
					dependsOn: [],
					annotations: [],
				},
			},
		});
	},
});
