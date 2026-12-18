import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { durableMessagingOperation } from "@hobo/core";
import {
	type AlchemyBindleMapping,
	mapBindleToAlchemy,
} from "@hobo/iac-alchemy";
import { StackContext } from "alchemy/StackContext";
import * as Effect from "effect/Effect";
import type { Miniflare } from "miniflare";
import { expect, it } from "vitest";
import { cloudflareBindleMappers } from "../src/cloudflare.js";
import { cloudflareD1TopicBusesMapper } from "../src/cloudflare-d1-topic-bus.js";
import { createCloudflareD1TopicBusPort } from "../src/cloudflare-d1-topic-bus-runtime.js";
import { application } from "./fixtures/cloudflare-d1-topic-component-app.js";
import { bundleWorker } from "./worker-bundle.js";
import { createWorkerd } from "./workerd.js";

it("runs async topic components against isolated mapped D1 buses in workerd", async () => {
	const root = dirname(dirname(fileURLToPath(import.meta.url)));
	const witRoot = resolve(root, "../../../runtime/wit");
	const fromWit = createRequire(join(witRoot, "package.json"));
	const { componentize } = await import(
		pathToFileURL(fromWit.resolve("componentize-qjs")).href
	);
	const { transpile, writeFiles } = await import(
		pathToFileURL(fromWit.resolve("@bytecodealliance/jco-transpile")).href
	);
	const directory = await mkdtemp(join(tmpdir(), "hobo-d1-topic-component-"));
	let simulator: Miniflare | undefined;
	try {
		const source = join(
			root,
			"test/fixtures/cloudflare-d1-topic-component-app.ts",
		);
		const mapping = mapBindleToAlchemy(
			application,
			{
				...cloudflareBindleMappers({
					workerModules: { web: source },
					sourceFence: {
						sourceDigest: `sha256:${"a".repeat(64)}`,
						environmentDigest: `sha256:${"b".repeat(64)}`,
						proofRef: "test:topic-component",
						verify: () => true,
					},
				}),
				topic: cloudflareD1TopicBusesMapper([
					["orders", "dead"],
					["alerts", "discard"],
				]),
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
		const databaseId = mapped.primary.dead?.FQN;
		const alertsId = mapped.primary.alerts?.FQN;
		const worker = mapped.primary.web;
		expect(mapped.primary.orders).toBe(mapped.primary.dead);
		expect(mapped.primary.alerts).toBe(mapped.primary.discard);
		expect(worker).toMatchObject({
			Type: "Cloudflare.Worker",
			Props: {
				env: {
					HOBO_RESOURCE_0: mapped.primary.alerts,
					HOBO_RESOURCE_1: mapped.primary.dead,
				},
			},
		});
		if (!databaseId || !alertsId || !worker?.FQN)
			throw new Error("mapped resources missing");
		const original = await readFile(
			join(
				witRoot,
				"wit/deps/hobo-durable-messaging/hobo-durable-messaging.wit",
			),
			"utf8",
		);
		const witPath = join(directory, "probe.wit");
		await writeFile(
			witPath,
			`${original}\nworld bridge-test { import messaging; export run: async func() -> string; }\n`,
		);
		const interfaceName = "hobo:durable-messaging/messaging@0.1.0";
		const guest = `import { limits, publish } from '${interfaceName}';
export async function run() {
 const l = await limits();
 const a = await publish({operation:{id:'v1.10000.abcdefghijklmn02',expiresAtMs:10000n},topic:'orders',message:{id:'m1',subject:'created',payload:new Uint8Array([4,7]),attributes:[]}});
 const b = await publish({operation:{id:'v1.10000.abcdefghijklmn03',expiresAtMs:10000n},topic:'alerts',message:{id:'m2',subject:'created',payload:new Uint8Array([9]),attributes:[]}});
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
			asyncImports: ["limits", "publish"].map(
				(name) => `${interfaceName}#${name}`,
			),
			asyncExports: ["run"],
			wasiShim: false,
		});
		const output = join(directory, "compiled");
		await writeFiles(compiled.files, { baseDir: output });
		const bundleDirectory = join(directory, "app");
		await bundleWorker(
			join(root, "test/fixtures/cloudflare-d1-topic-component-app.ts"),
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
			compatibilityFlags: ["nodejs_compat"],
			modules: [
				{ type: "ESModule", path: "entry.js", contents: entry },
				{
					type: "ESModule",
					path: "application.js",
					contents: await readFile(join(bundleDirectory, "main.js"), "utf8"),
				},
				{
					type: "ESModule",
					path: "probe.js",
					contents: await readFile(join(output, "probe.js"), "utf8"),
				},
				...wasm,
			],
			d1Databases: { HOBO_RESOURCE_0: alertsId, HOBO_RESOURCE_1: databaseId },
		});
		const database = await simulator.getD1Database("HOBO_RESOURCE_1");
		const alertsDatabase = await simulator.getD1Database("HOBO_RESOURCE_0");
		const provisioner = createCloudflareD1TopicBusPort({
			database,
			busKey: "topics",
			scope: { tenant: "tenant", instance: "shop" },
			semanticDigest: `sha256:${"a".repeat(64)}`,
			topic: "orders",
			additionalTopics: ["dead"],
			now: () => 1000,
			authorize: () => true,
		});
		const alertsProvisioner = createCloudflareD1TopicBusPort({
			database: alertsDatabase,
			busKey: "topics",
			scope: { tenant: "tenant", instance: "shop" },
			semanticDigest: `sha256:${"a".repeat(64)}`,
			topic: "alerts",
			additionalTopics: ["discard"],
			now: () => 1000,
			authorize: () => true,
		});
		expect(
			await provisioner.port.ensureTopic({
				topic: "orders",
				operation: durableMessagingOperation(10_000, "0000000000000001"),
			}),
		).toMatchObject({ status: "committed" });
		expect(
			await alertsProvisioner.port.ensureTopic({
				topic: "alerts",
				operation: durableMessagingOperation(10_000, "0000000000000002"),
			}),
		).toMatchObject({ status: "committed" });
		const before = await Promise.all([
			provisioner.store.load(),
			alertsProvisioner.store.load(),
		]);
		const response = await simulator.dispatchFetch("http://test/");
		expect(response.status).toBe(200);
		expect(await response.text()).toBe("available:committed:committed");
		const after = await Promise.all([
			provisioner.store.load(),
			alertsProvisioner.store.load(),
		]);
		for (let index = 0; index < before.length; index++) {
			const prior = before[index];
			const current = after[index];
			expect(prior?.status).toBe("available");
			expect(current?.status).toBe("available");
			if (
				prior?.status !== "available" ||
				current?.status !== "available" ||
				current.revision !== prior.revision + 1
			)
				throw new Error("cross-bus component call changed the wrong journal");
		}
		expect(
			(
				await database
					.prepare("SELECT queue_key FROM hobo_atomic_queue_state")
					.all()
			).results,
		).toEqual([{ queue_key: "topics" }]);
	} finally {
		await simulator?.dispose();
		await rm(directory, { recursive: true, force: true });
	}
}, 120_000);
