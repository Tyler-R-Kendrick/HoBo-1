import { spawn } from "node:child_process";
import { createSecretKey } from "node:crypto";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { join } from "node:path";
import { Namespace, NamespaceProvider, Providers } from "@alchemy.run/rivet";
import {
	alchemyTarget,
	createAlchemyIacProvider,
	mapBindleToAlchemy,
} from "@hobo/iac-alchemy";
import { Stack } from "alchemy";
import * as Alchemist from "alchemy/Alchemist";
import * as Provider from "alchemy/Provider";
import { inMemoryState } from "alchemy/State";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import {
	rivetNamespaceBindleMappers,
	rivetNamespaceResourceId,
} from "../src/rivet-namespace.ts";
import {
	routeFixture,
	testOperation,
	testStateOwnership,
} from "./route-fixture.ts";

const require = createRequire(import.meta.url);
const rivetRequire = createRequire(require.resolve("rivetkit"));
const { getEnginePath } = rivetRequire("@rivetkit/engine-cli");
const reservePort = () =>
	new Promise((resolve, reject) => {
		const server = createServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () =>
			resolve([server.address().port, server]),
		);
	});
const ports = await Promise.all(Array.from({ length: 3 }, reservePort));
const [enginePort, peerPort, metricsPort] = ports.map(([port]) => port);
for (const [, server] of ports)
	await new Promise((resolve) => server.close(resolve));
const token = "local-test-token";
const endpoint = `http://127.0.0.1:${enginePort}`;
const logDirectory = join(process.cwd(), "log");
const objects = join(process.cwd(), "objects");
await mkdir(logDirectory);
await mkdir(objects);
const config = {
	auth: { admin_token: token },
	guard: { host: "127.0.0.1", port: enginePort },
	api_peer: { host: "127.0.0.1", port: peerPort },
	metrics: { host: "127.0.0.1", port: metricsPort },
	topology: {
		datacenter_label: 1,
		datacenters: {
			default: {
				datacenter_label: 1,
				is_leader: true,
				public_url: endpoint,
				peer_url: `http://127.0.0.1:${peerPort}`,
			},
		},
	},
	storage: {
		log_directory: logDirectory,
		auto_provision_partitions: 1,
		balancing: { enabled: false },
		log_shard: {
			max_disk_bytes: 268435456,
			segment_bytes: 16777216,
			preallocate_segments: 1,
		},
		cold_store: { disk_cache_bytes: 0 },
		write_to_cold_after_ms: 500,
		stop_timeout_ms: 1500,
		stop_teardown_ms: 1000,
	},
	object_storage: { primary: { file_system: { path: objects } } },
	telemetry: { enabled: false },
	runtime: {
		worker_shutdown_duration: 1,
		guard_shutdown_duration: 1,
		force_shutdown_duration: 5,
	},
};
const configFile = join(process.cwd(), "engine.json");
await writeFile(configFile, JSON.stringify(config));
const engine = spawn(getEnginePath(), ["--config", configFile], {
	stdio: ["ignore", "pipe", "pipe"],
});
const engineDone = once(engine, "exit");
let engineLog = "";
for (const stream of [engine.stdout, engine.stderr])
	stream.on("data", (chunk) => {
		engineLog = (engineLog + chunk).slice(-12000);
	});
const namespaceName = "hobo-project-test";
async function namespaces() {
	const response = await fetch(`${endpoint}/namespaces?name=${namespaceName}`, {
		headers: { authorization: `Bearer ${token}` },
		signal: AbortSignal.timeout(2000),
	});
	if (!response.ok)
		throw new Error(`namespace lookup failed: ${response.status}`);
	return (await response.json()).namespaces;
}
try {
	const deadline = Date.now() + 30_000;
	let ready = false;
	while (Date.now() < deadline) {
		if (engine.exitCode !== null || engine.signalCode !== null)
			throw new Error("Rivet engine exited before readiness");
		try {
			await namespaces();
			ready = true;
			break;
		} catch {
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
	}
	if (!ready) throw new Error("Rivet namespace API did not become ready");
	const resourceId = rivetNamespaceResourceId("shop", "project");
	const mappers = rivetNamespaceBindleMappers([
		{
			bindleName: "shop",
			resourceName: "project",
			endpoint,
			namespaceName,
			token: Redacted.make(token),
		},
	]);
	const providers = Layer.effect(
		Providers,
		Provider.collection([Namespace]),
	).pipe(
		Layer.provide(NamespaceProvider()),
		Layer.provide(FetchHttpClient.layer),
	);
	const bindle = {
		name: "shop",
		resources: {
			project: {
				kind: "project",
				name: "project",
				stableId: "project:project",
				declaredAllow: [],
				dependsOn: [],
				annotations: [],
			},
		},
		edges: [],
		requirements: {},
		entrypoint: () => undefined,
	};
	const stack = Stack(
		"App",
		{ providers, state: inMemoryState() },
		mapBindleToAlchemy(bindle, mappers, {
			assessRequirements: () => ({ status: "supported" }),
		}).pipe(Effect.map(() => ({}))),
	);
	process.env.ALCHEMY_HOME = join(process.cwd(), "auth");
	let admissions = 0;
	const provider = createAlchemyIacProvider({
		stateOwnership: testStateOwnership,
		stack,
		route: routeFixture().port,
		resolveRoute: ({ requestId }) => ({
			requestId: requestId ?? "logical",
			operation: {
				...testOperation,
				operationId: `sha256:${(requestId === "denied" ? "e" : "f").repeat(64)}`,
			},
		}),
		runtimeLayer: Alchemist.layer(),
		runtimeDirectory: process.cwd(),
		target: alchemyTarget({
			targetId: "target",
			tenantId: "tenant",
			stackName: "App",
			stage: "test",
			programResourceId: "app",
			sourceDigest: `sha256:${"a".repeat(64)}`,
			inventoryEvidenceRef: "inventory",
			resources: [
				{
					resourceId,
					resourceType: "Rivet.Namespace",
					providerId: "rivet",
					providerAccountRef: "account",
					productId: "namespace",
				},
			],
		}),
		financial: {
			assess: (plan) => ({ plan }),
			admit: async (requestId) => {
				if ((await namespaces()).some((row) => row.name === namespaceName))
					throw new Error("namespace existed before admission");
				admissions++;
				if (requestId === "denied")
					return {
						requestId,
						targetId: "target",
						status: "denied",
						code: "BUDGET_DENIED",
						message: "",
						budget: { evaluation: "denied", reservation: "not-created" },
					};
				return {
					requestId,
					targetId: "target",
					status: "admitted",
					code: "",
					message: "",
					budget: { evaluation: "allowed", reservation: "held" },
					reservation: {
						reservationId: `iac:${requestId}`,
						executionDigest: `sha256:${"4".repeat(64)}`,
					},
					requestDigest: `sha256:${"b".repeat(64)}`,
					inventoryHash: `sha256:${"c".repeat(64)}`,
					modelHash: `sha256:${"d".repeat(64)}`,
					quoteHash: `sha256:${"e".repeat(64)}`,
				};
			},
			revalidate: () => true,
			uncertain: () => {},
		},
		composite: {
			proofRef: "host",
			environmentDigest: `sha256:${"b".repeat(64)}`,
			sourceRequirements: [],
			secretFingerprint: {
				key: createSecretKey(Buffer.alloc(32, 23)),
				epoch: "host-key-1",
				proofRef: "host:key",
				verify: () => true,
			},
			verifyEnvironment: () => true,
			verifyPlan: () => true,
		},
	});
	const program = {
		programId: "p",
		deploymentId: "d",
		resourceId: "app",
		provider: "rivet",
		driver: "external",
		action: "apply",
		stackName: "App",
		operationGeneration: "create-1",
	};
	const deniedProgram = { ...program, operationGeneration: "denied-1" };
	const plan = await provider.preview(deniedProgram);
	if (plan.changes !== 1)
		throw new Error("project did not map to one namespace");
	let budgetDenied = false;
	try {
		await provider.applyWithAdmission(deniedProgram, "denied");
	} catch (error) {
		if (error?.code !== "BUDGET_DENIED") throw error;
		budgetDenied = true;
	}
	if (
		!budgetDenied ||
		admissions !== 1 ||
		(await namespaces()).some((row) => row.name === namespaceName)
	)
		throw new Error("denied budget admission created a namespace");
	await provider.preview(program);
	await provider.applyWithAdmission(program, "create");
	if (
		admissions !== 2 ||
		!(await namespaces()).some((row) => row.name === namespaceName)
	)
		throw new Error("admitted namespace was not created on Rivet");
	const unchanged = await provider.preview({
		...program,
		operationGeneration: "inspect-1",
	});
	if (unchanged.changes !== 0 || admissions !== 2)
		throw new Error("existing namespace did not reconcile as unchanged");
	let denied = false;
	try {
		await provider.preview({
			...program,
			action: "destroy",
			operationGeneration: "destroy-1",
		});
	} catch (error) {
		if (error?.code !== "RIVET_NAMESPACE_LIFECYCLE_UNSUPPORTED") throw error;
		denied = true;
	}
	if (
		!denied ||
		admissions !== 2 ||
		!(await namespaces()).some((row) => row.name === namespaceName)
	)
		throw new Error("namespace destruction was not denied before admission");
	process.stdout.write("rivet-namespace-live-ok");
} catch (error) {
	process.stderr.write(`Rivet engine log:\n${engineLog}\n`);
	throw error;
} finally {
	if (engine.exitCode === null && engine.signalCode === null)
		engine.kill("SIGTERM");
	await engineDone.catch(() => {});
}
