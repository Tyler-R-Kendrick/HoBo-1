import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	type BindleBucketAsyncImports,
	instantiateBindleBucketAsync,
} from "@hobo/runtime-core/bindle-bucket-host";
import * as Effect from "effect/Effect";
import { setup } from "rivetkit";
import { createClient } from "rivetkit/client";
import { setupTest } from "rivetkit/test";
import type { TestContext } from "vitest";
import { createRivetBindleBucketApplication } from "../src/rivet-bindle-bucket.ts";
import { createRivetBindleBucketMappers } from "../src/rivet-bindle-bucket-mapper.ts";
import { createRivetAsyncKvActor } from "../src/rivet-kv.js";

const require = createRequire(import.meta.url);
const rivetRequire = createRequire(require.resolve("rivetkit"));
const { getEnginePath } = rivetRequire("@rivetkit/engine-cli");

const reservePort = (): Promise<[number, Server]> =>
	new Promise((resolve, reject) => {
		const server = createServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			/* oxlint-disable anti-slop/no-runtime-typeof */
			if (address === null || typeof address === "string") {
				server.close();
				reject(new Error("TCP test port is unavailable"));
				return;
			}
			/* oxlint-enable anti-slop/no-runtime-typeof */
			resolve([address.port, server]);
		});
	});
const ports = await Promise.all([
	reservePort(),
	reservePort(),
	reservePort(),
	reservePort(),
	reservePort(),
]);
const [enginePort, peerPort, metricsPort, httpPort, combinedHttpPort] = [
	ports[0][0],
	ports[1][0],
	ports[2][0],
	ports[3][0],
	ports[4][0],
];
for (const [, server] of ports)
	await new Promise((resolve) => server.close(resolve));

const token = "local-test-token";
const logDirectory = join(process.cwd(), "log");
const objects = join(process.cwd(), "objects");
await mkdir(logDirectory);
await mkdir(objects);
const publicUrl = `http://127.0.0.1:${enginePort}`;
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
				public_url: publicUrl,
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
let engineLog = "";
for (const stream of [engine.stdout, engine.stderr]) {
	stream.on("data", (chunk) => {
		engineLog = (engineLog + chunk).slice(-12000);
	});
}
const engineDone = once(engine, "exit");
const callbacks: Array<Parameters<TestContext["onTestFinished"]>[0]> = [];
async function shutdownWithin(name: string, action: () => Promise<void>) {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			action(),
			new Promise<never>((_resolve, reject) => {
				timer = setTimeout(
					() => reject(new Error(`${name} shutdown timed out`)),
					5000,
				);
			}),
		]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}
// oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion
const fixtureContext = {
	onTestFinished(callback: Parameters<TestContext["onTestFinished"]>[0]) {
		callbacks.push(callback);
	},
} as TestContext;
let combinedRegistry: ReturnType<typeof setup> | undefined;
let fixedClient: ReturnType<typeof createClient> | undefined;
const storage = createRivetAsyncKvActor({
	actorName: "store",
	semanticDigest: `sha256:${"a".repeat(64)}`,

	verifyIngress: ({ actorName }) => actorName === "store",
	authorize: ({ actorKey, headers }) =>
		["tenant-a", "tenant-b"].includes(actorKey[0] ?? "") &&
		headers.get("authorization") === "test",
});
const registry = setup({
	use: { store: storage.actor },
	noWelcome: true,
	endpoint: publicUrl,
	token,
	startEngine: false,
	httpHost: "127.0.0.1",
	httpPort,
	shutdown: { gracePeriodMs: 2000, disableSignalHandlers: true },
});
try {
	const startupDeadline = Date.now() + 30_000;
	let ready = false;
	while (Date.now() < startupDeadline) {
		if (engine.exitCode !== null || engine.signalCode !== null)
			throw new Error("Rivet engine exited before becoming ready");
		try {
			const response = await fetch(publicUrl, {
				signal: AbortSignal.timeout(500),
			});
			await response.arrayBuffer();
			ready = true;
			break;
		} catch {
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
	}
	if (!ready)
		throw new Error("Rivet engine did not become ready within 30 seconds");
	const { client } = await setupTest(fixtureContext, registry);

	const withinSetupDeadline = async <T,>(
		promise: PromiseLike<T>,
		deadline: number,
	): Promise<T> => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			return await Promise.race([
				promise,
				new Promise<never>((_, reject) => {
					timer = setTimeout(
						() => reject(new Error("Rivet setup timed out")),
						Math.max(0, deadline - Date.now()),
					);
				}),
			]);
		} finally {
			if (timer !== undefined) clearTimeout(timer);
		}
	};
	/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters */
	const isOverloaded = (error: unknown): boolean =>
		typeof error === "object" &&
		error !== null &&
		"group" in error &&
		error.group === "depot" &&
		"code" in error &&
		error.code === "overloaded";
	/* oxlint-enable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters */
	const resolveReady = async (actorKey: string[]) => {
		const deadline = Date.now() + 30_000;
		let actorId: string | undefined;
		while (actorId === undefined) {
			try {
				actorId = await withinSetupDeadline(
					client.store.getOrCreate(actorKey).resolve(),
					deadline,
				);
			} catch (error) {
				if (!isOverloaded(error) || Date.now() >= deadline) throw error;
				await new Promise((resolve) => setTimeout(resolve, 150));
			}
		}
		const handle = client.store.getForId(actorId);
		while (Date.now() < deadline) {
			try {
				const response = await withinSetupDeadline(
					handle.fetch("/health", {
						method: "GET",
						redirect: "error",
						signal: AbortSignal.timeout(1_000),
					}),
					deadline,
				);
				const body = await withinSetupDeadline(response.json(), deadline);
				if (response.status === 404 && body.error === "not-found")
					return { actorId, handle };
			} catch {
				void handle;
			}
			await new Promise((resolve) => setTimeout(resolve, 150));
		}
		throw new Error(
			"Rivet actor was not ready within the bounded setup deadline",
		);
	};

	const actorKey = ["tenant-a", "application"];
	const { actorId } = await resolveReady(actorKey);
	await registry.shutdown();
	const liveClient = createClient({ endpoint: publicUrl, token });
	fixedClient = liveClient;
	const liveStore = liveClient.store;
	if (liveStore === undefined) throw new Error("store client is unavailable");
	const attestations: string[] = [];
	const journal: Array<{ requestId: string; fingerprint: string }> = [];
	let dispatches = 0;
	let scopeActive = true;
	let revokeOnFetch = false;
	const binding = createRivetBindleBucketApplication({
		actorName: "web",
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
		verifyBucket: () => scopeActive,
		storage,
		transport: {
			actorName: "store",
			actorId,
			actorKey,
			semanticDigest: `sha256:${"a".repeat(64)}`,
			verifyTransport: (claim) => {
				attestations.push(claim.phase);
				if (claim.phase === "dispatch")
					journal.push({
						requestId: claim.requestId,
						fingerprint: claim.fingerprint,
					});

				return claim.actorId === actorId && claim.singleDispatch === true;
			},
			fetch: async (path, init) => {
				dispatches++;
				const headers = new Headers(init.headers);
				headers.set("authorization", "test");
				const response = await liveStore
					.getForId(actorId)
					.fetch(path, { ...init, headers });
				if (revokeOnFetch) scopeActive = false;
				return response;
			},
		},
		verifyScope: (claim) =>
			scopeActive &&
			claim.scope.actorId === actorId &&
			claim.scope.actorKey.join("/") === "tenant-a/application",
		authorize: ({ actorKey, request }) =>
			actorKey[0] === "tenant-a" &&
			request.headers.get("authorization") === "http-test",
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
						value: result.value && new TextDecoder().decode(result.value.body),
					})
				: Response.json(result);
		},
	});
	const application = binding.application;
	combinedRegistry = setup({
		use: { web: application.http.actor, store: storage.actor },
		noWelcome: true,
		endpoint: publicUrl,
		token,
		startEngine: false,
		httpHost: "127.0.0.1",
		httpPort: combinedHttpPort,
		shutdown: { gracePeriodMs: 2000, disableSignalHandlers: true },
	});
	const source = {
		main: new URL(import.meta.url).pathname,
		resourceName: "web",
		actorName: "web",
		kind: "web" as const,
		sourceDigest: `sha256:${"b".repeat(64)}`,
		sourceFence: {
			sourceDigest: `sha256:${"b".repeat(64)}`,
			environmentDigest: `sha256:${"a".repeat(64)}`,
			proofRef: "test:source",
			verify: () => true,
		},
		registry: combinedRegistry,
		binding: application.http,
		verifySource: () => true,
	};
	const mapper = createRivetBindleBucketMappers({
		application: binding,
		source,
		poolDigest: `sha256:${"c".repeat(64)}`,
		isolationDigest: `sha256:${"d".repeat(64)}`,
		poolHost: {
			deployExternal: () => Effect.void,
			deployCrate: () => Effect.void,
		},
		verifyPool: () => true,
	}).web;
	mapper.validate({
		declaration: {
			name: "web",
			kind: "web",
			stableId: "web:web",
			declaredAllow: [],
			dependsOn: ["bucket"],
			annotations: [],
		},
		entrypoint: application.http.entrypoint,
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
	const { client: combined } = await setupTest(
		fixtureContext,
		combinedRegistry,
	);
	const combinedWeb = combined.web;
	if (combinedWeb === undefined) throw new Error("web client is unavailable");
	const deadline = Date.now() + 30_000;
	let webId: string | undefined;
	while (webId === undefined) {
		try {
			webId = await withinSetupDeadline(
				combinedWeb.getOrCreate(["tenant-a"]).resolve(),
				deadline,
			);
		} catch (error) {
			if (!isOverloaded(error) || Date.now() >= deadline) throw error;
			await new Promise((resolve) => setTimeout(resolve, 150));
		}
	}
	const web = combinedWeb.getForId(webId);
	let webReady = false;
	while (Date.now() < deadline) {
		try {
			const response = await withinSetupDeadline(
				web.fetch("/ready", {
					method: "GET",
					redirect: "error",
					headers: { authorization: "http-test" },
					signal: AbortSignal.timeout(1000),
				}),
				deadline,
			);
			if (response.status === 200 && (await response.text()) === "ready") {
				webReady = true;
				break;
			}
		} catch {
			webReady = false;
		}
		await new Promise((resolve) => setTimeout(resolve, 150));
	}
	if (!webReady) throw new Error("Rivet HTTP actor did not become ready");
	const write = await web.fetch("/write", {
		method: "POST",
		redirect: "error",
		headers: { authorization: "http-test" },
	});
	const written = await write.json();
	if (write.status !== 200 || written.status !== "ok")
		throw new Error(`write failed: ${JSON.stringify(written)}`);
	const read = await web.fetch("/read", {
		method: "GET",
		redirect: "error",
		headers: { authorization: "http-test" },
	});
	const value = await read.json();
	if (read.status !== 200 || value.status !== "ok" || value.value !== "hello")
		throw new Error(`read failed: ${JSON.stringify(value)}`);
	if (
		dispatches !== 2 ||
		attestations.join(",") !== "dispatch,receipt,dispatch,receipt"
	)
		throw new Error(`unexpected transport calls ${dispatches} ${attestations}`);
	const denied = await web.fetch("/read", {
		method: "GET",
		redirect: "error",
		headers: { authorization: "other" },
	});
	if (denied.status !== 403 || dispatches !== 2)
		throw new Error("HTTP principal denial reached KV");
	await denied.arrayBuffer();
	const deniedDelete = await web.fetch("/delete", {
		method: "DELETE",
		redirect: "error",
		headers: { authorization: "http-test" },
	});
	const deniedDeleteBody = await deniedDelete.json();
	if (
		deniedDeleteBody.status !== "denied" ||
		deniedDeleteBody.code !== "forbidden" ||
		dispatches !== 2
	)
		throw new Error("undeclared delete reached storage");
	const wasm = await web.fetch("/wasm", {
		method: "GET",
		redirect: "error",
		headers: { authorization: "http-test" },
	});
	const wasmResult = await wasm.json();
	if (
		wasm.status !== 200 ||
		wasmResult.component !== "ok:ok:9:denied:forbidden" ||
		Number(dispatches) !== 4
	)
		throw new Error(`component binding failed: ${JSON.stringify(wasmResult)}`);
	revokeOnFetch = true;
	const revoked = await web.fetch("/read", {
		method: "GET",
		redirect: "error",
		headers: { authorization: "http-test" },
	});
	const revokedBody = await revoked.json();
	if (
		revoked.status !== 503 ||
		revokedBody.execution !== "possibly-completed" ||
		Number(dispatches) !== 5
	)
		throw new Error(
			`revoked result was disclosed: ${JSON.stringify(revokedBody)}`,
		);
	/* oxlint-disable anti-slop/no-runtime-typeof */
	if (
		typeof journal[4]?.requestId !== "string" ||
		typeof journal[4]?.fingerprint !== "string"
	)
		throw new Error("host journal did not retain the operation correlation");
	/* oxlint-enable anti-slop/no-runtime-typeof */
} catch (error) {
	process.stderr.write(`Rivet engine log:\n${engineLog}\n`);
	throw error;
} finally {
	try {
		try {
			for (const callback of callbacks)
				await shutdownWithin("test context", async () => {
					await callback(fixtureContext);
				});
		} finally {
			try {
				if (fixedClient)
					await shutdownWithin("client", () => fixedClient.dispose());
			} finally {
				try {
					if (combinedRegistry)
						await shutdownWithin("combined registry", () =>
							combinedRegistry.shutdown(),
						);
				} finally {
					await shutdownWithin("registry", () => registry.shutdown());
				}
			}
		}
	} finally {
		if (engine.exitCode === null && engine.signalCode === null)
			engine.kill("SIGTERM");
		const timer = setTimeout(() => engine.kill("SIGKILL"), 5000);
		try {
			await engineDone;
		} finally {
			clearTimeout(timer);
		}
	}
}
await new Promise<void>((resolve, reject) =>
	process.stdout.write(
		"rivet-bindle-bucket-live-ok source-auth=stub pool-host=stub ingress=unverified receipt-auth=unverified host-journal=unverified",
		(error) => (error ? reject(error) : resolve()),
	),
);
process.exit(0);
