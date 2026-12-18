import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	type AlchemyBindleMapping,
	mapBindleToAlchemy,
} from "@hobo/iac-alchemy";
import { StackContext } from "alchemy/StackContext";
import * as Effect from "effect/Effect";
import type { Miniflare } from "miniflare";
import { expect, it } from "vitest";
import { testStack } from "../../../../testing/conformance/test/stack-fixture.js";
import { cloudflareD1DurableQueueMapper } from "../src/cloudflare-d1-queue-mapper.js";
import { cloudflareNativeR2BindleMappers } from "../src/cloudflare-native-r2.js";
import { application } from "./fixtures/cloudflare-r2-queue-app.js";
import { bundleWorker } from "./worker-bundle.js";
import { workerModuleSource } from "./worker-module-source.js";
import { createWorkerd } from "./workerd.js";

it("routes one Worker to its mapped R2 proxy and D1 queue in workerd", async () => {
	const directory = await mkdtemp(join(tmpdir(), "hobo-r2-d1-worker-"));
	let simulator: Miniflare | undefined;
	try {
		const main = fileURLToPath(
			new URL("./fixtures/cloudflare-r2-queue-app.ts", import.meta.url),
		);
		const mapped = await Effect.runPromise(
			mapBindleToAlchemy(
				application,
				{
					...cloudflareNativeR2BindleMappers({
						workerModules: { web: main },
						sourceFence: {
							sourceDigest: `sha256:${"a".repeat(64)}`,
							environmentDigest: `sha256:${"b".repeat(64)}`,
							proofRef: "test:r2-queue",
							verify: () => true,
						},
						verifyBucket: () => true,
						verifyGrant: () => true,
					}),
					queue: cloudflareD1DurableQueueMapper(),
				},
				{ assessRequirements: () => ({ status: "supported" as const }) },
			).pipe(
				Effect.provideService(StackContext, testStack("shop")),
			) as Effect.Effect<AlchemyBindleMapping>,
		);
		const proxy = mapped.primary.assets,
			queue = mapped.primary.jobs,
			worker = mapped.primary.web;
		const bucket = mapped.resources.find(
			(resource) => resource.Type === "Cloudflare.R2.Bucket",
		);
		expect(mapped.resources).toHaveLength(4);
		expect(proxy).toMatchObject({
			Type: "Cloudflare.Worker",
			Props: { env: { HOBO_R2_ALLOW: "read" } },
		});
		expect(queue).toMatchObject({ Type: "Cloudflare.D1Database" });
		expect(worker).toMatchObject({
			Type: "Cloudflare.Worker",
			Props: {
				env: { HOBO_RESOURCE_0: proxy, HOBO_RESOURCE_1: queue },
				compatibility: { date: "2026-01-01", flags: ["nodejs_compat"] },
			},
		});
		if (!proxy?.FQN || !queue?.FQN || !worker?.FQN || !bucket?.FQN)
			throw new Error("mapped resources missing");
		const compatibility = worker.Props.compatibility;
		await bundleWorker(main, directory, "main.js");
		const names = [
			"cloudflare-r2-proxy",
			"cloudflare-r2-protocol",
			"async-boundary",
			"worker-boundary",
			"code-unit-order",
			"cloudflare-capacity",
			"cloudflare-native-promise",
			"cloudflare-native-await",
			"cloudflare-byte-stream",
			"cloudflare-web-options",
		];
		const modules = await Promise.all(
			names.map(async (name) => ({
				type: "ESModule" as const,
				path: `${name}.js`,
				contents: workerModuleSource(name),
			})),
		);
		simulator = createWorkerd({
			compatibilityDate: "2026-01-01",
			compatibilityFlags: ["nodejs_compat"],
			workers: [
				{
					name: worker.FQN,
					compatibilityDate: compatibility.date,
					compatibilityFlags: compatibility.flags,
					modules: [
						{
							type: "ESModule",
							path: "main.js",
							contents: await readFile(join(directory, "main.js"), "utf8"),
						},
					],
					serviceBindings: { HOBO_RESOURCE_0: proxy.FQN },
					d1Databases: { HOBO_RESOURCE_1: queue.FQN },
				},
				{
					name: proxy.FQN,
					modules,
					r2Buckets: { HOBO_R2_BUCKET: bucket.FQN },
					bindings: { HOBO_R2_ALLOW: "read" },
				},
			],
		});
		const object = await simulator.getR2Bucket("HOBO_R2_BUCKET", proxy.FQN);
		await object.put("hello", new TextEncoder().encode("hello"), {
			httpMetadata: { contentType: "text/plain" },
		});
		const app = await simulator.getWorker(worker.FQN);
		expect(await (await app.fetch("https://app.test/")).json()).toEqual({
			object: "hello",
			queued: "committed",
		});
		const database = await simulator.getD1Database(
			"HOBO_RESOURCE_1",
			worker.FQN,
		);
		expect(
			(
				await database
					.prepare("SELECT queue_key FROM hobo_atomic_queue_state")
					.all()
			).results,
		).toEqual([{ queue_key: "jobs" }]);
	} finally {
		await simulator?.dispose();
		await rm(directory, { recursive: true, force: true });
	}
}, 120_000);
