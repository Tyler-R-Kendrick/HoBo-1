import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	type AlchemyBindleMapping,
	mapBindleToAlchemy,
} from "@hobo/iac-alchemy";
import { StackContext } from "alchemy/StackContext";
import * as Effect from "effect/Effect";
import type { Miniflare } from "miniflare";
import { expect, it } from "vitest";
import { cloudflareBindleMappers } from "../src/cloudflare.js";
import { cloudflareD1DurableQueueMapper } from "../src/cloudflare-d1-queue-mapper.js";
import { application } from "./fixtures/cloudflare-d1-queue-component-app.js";
import { bundleWorker } from "./worker-bundle.js";
import { createWorkerd } from "./workerd.js";

it("runs a verified async queue component against D1 in workerd", async () => {
	const root = dirname(dirname(fileURLToPath(import.meta.url)));
	const witRoot = resolve(root, "../../../runtime/wit");
	const fromWit = createRequire(join(witRoot, "package.json"));
	const { componentize } = await import(
		pathToFileURL(fromWit.resolve("componentize-qjs")).href
	);
	const { transpile, writeFiles } = await import(
		pathToFileURL(fromWit.resolve("@bytecodealliance/jco-transpile")).href
	);
	const directory = await mkdtemp(join(tmpdir(), "hobo-d1-queue-component-"));
	let simulator: Miniflare | undefined;
	try {
		const source = join(
			root,
			"test/fixtures/cloudflare-d1-queue-component-app.ts",
		);
		const mapping = mapBindleToAlchemy(
			application,
			{
				...cloudflareBindleMappers({
					workerModules: { web: source },
					sourceFence: {
						sourceDigest: `sha256:${"a".repeat(64)}`,
						environmentDigest: `sha256:${"b".repeat(64)}`,
						proofRef: "test:queue-component",
						verify: () => true,
					},
				}),
				queue: cloudflareD1DurableQueueMapper(),
			},
			{ assessRequirements: () => ({ status: "supported" }) },
		);
		const mapped = await Effect.runPromise(
			Effect.provideService(mapping, StackContext, {
				name: "shop",
				stage: "test",
				resources: {},
				bindings: {},
				actions: {},
			}) as Effect.Effect<AlchemyBindleMapping>,
		);
		const databaseId = mapped.primary.jobs?.FQN;
		const worker = mapped.primary.web;
		expect(worker).toMatchObject({
			Type: "Cloudflare.Worker",
			Props: { env: { HOBO_RESOURCE_0: mapped.primary.jobs } },
		});
		if (!databaseId || !worker?.FQN)
			throw new Error("mapped resources missing");
		const original = await readFile(
			join(witRoot, "wit/deps/hobo-queue/hobo-queue.wit"),
			"utf8",
		);
		const witPath = join(directory, "probe.wit");
		await writeFile(
			witPath,
			`${original}\nworld bridge-test { import queue; export run: async func() -> string; }\n`,
		);
		const interfaceName = "hobo:queue/queue@0.1.0";
		const guest = `import { limits, enqueue, dequeue } from '${interfaceName}';
export async function run() {
 const l = await limits();
 const a = await enqueue({operation:{id:'v1.10000.abcdefghijklmn01',expiresAtMs:10000n},message:{idempotencyKey:'job',body:new Uint8Array([4,7]),attributes:[],availableAtMs:undefined}});
 const b = await dequeue({operation:{id:'v1.10000.abcdefghijklmn02',expiresAtMs:10000n},maxMessages:1,visibilityTimeoutMs:10n});
 return l.tag + ':' + a.tag + ':' + b.tag;
}`;
		const built = await componentize({
			witPath,
			jsSource: guest,
			world: "bridge-test",
			stubWasi: true,
		});
		const binary = join(directory, "probe.wasm");
		await writeFile(binary, built.component);
		const compiled = await transpile(binary, {
			name: "probe",
			instantiation: "async",
			asyncMode: "jspi",
			asyncImports: ["limits", "enqueue", "dequeue"].map(
				(name) => `${interfaceName}#${name}`,
			),
			asyncExports: ["run"],
			wasiShim: false,
		});
		const output = join(directory, "compiled");
		await writeFiles(compiled.files, { baseDir: output });
		const bundleDirectory = join(directory, "app");
		await bundleWorker(
			join(root, "test/fixtures/cloudflare-d1-queue-component-app.ts"),
			bundleDirectory,
			"main.js",
		);
		const names = (await readdir(output))
			.filter((name) => name.endsWith(".wasm"))
			.sort();
		if (names.length === 0) throw new Error("component has no core modules");
		const imports = names
			.map((name, index) => `import module${index} from './${name}';`)
			.join("\n");
		const mappings = names
			.map((name, index) => `${JSON.stringify(name)}: module${index}`)
			.join(",");
		const digest = `sha256:${createHash("sha256").update(built.component).digest("hex")}`;
		const entry = `import { createProbe } from './application.js';\nimport { instantiate } from './probe.js';\n${imports}\nexport default createProbe(instantiate, {${mappings}}, ${JSON.stringify(digest)});`;
		const wasm = await Promise.all(
			names.map(async (name) => ({
				type: "CompiledWasm" as const,
				path: name,
				contents: await readFile(join(output, name)),
			})),
		);
		simulator = createWorkerd({
			compatibilityDate: "2026-01-01",
			workers: [
				{
					name: worker.FQN,
					compatibilityFlags: ["nodejs_compat"],
					modules: [
						{ type: "ESModule", path: "entry.js", contents: entry },
						{
							type: "ESModule",
							path: "application.js",
							contents: await readFile(
								join(bundleDirectory, "main.js"),
								"utf8",
							),
						},
						{
							type: "ESModule",
							path: "probe.js",
							contents: await readFile(join(output, "probe.js"), "utf8"),
						},
						...wasm,
					],
					d1Databases: { HOBO_RESOURCE_0: databaseId },
				},
			],
		});
		const response = await simulator.dispatchFetch("http://test/");
		expect(response.status).toBe(200);
		expect(await response.text()).toBe("available:committed:unknown");
		const database = await simulator.getD1Database(
			"HOBO_RESOURCE_0",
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
