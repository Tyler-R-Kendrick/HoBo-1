import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DURABLE_QUEUE_MAX_LIMITS } from "@hobo/core";
import { instantiateBindleQueueAsync } from "@hobo/runtime-core/bindle-queue-component";
import { createRivetDurableQueueActor } from "@hobo/runtime-rivet";
import { setup } from "rivetkit";
import { setupTest } from "rivetkit/test";
import { createRivetHttpWitQueueApplication } from "../src/rivet-http-wit-queue.ts";
import { startFixtureEngine } from "./support/rivet-test-engine.js";

const token = "local-test-token";
const engine = await startFixtureEngine(token, 1);
const publicUrl = engine.endpoint;
const httpPort = engine.httpPort();

async function shutdownWithin(name, action) {
	let timer;
	try {
		await Promise.race([
			action(),
			new Promise((_resolve, reject) => {
				timer = setTimeout(
					() => reject(new Error(`${name} shutdown timed out`)),
					5000,
				);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

const callbacks = [];
const limits = {
	...DURABLE_QUEUE_MAX_LIMITS,
	payloadBytes: 64,
	retainedMessages: 4,
	retainedReceipts: 20,
};
const queue = createRivetDurableQueueActor({
	actorName: "jobs",
	queueKey: "jobs",
	semanticDigest: `sha256:${"a".repeat(64)}`,
	allow: ["enqueue"],
	limits,
	now: Date.now,
	maxInFlight: 2,
	timeoutMs: 5000,
	authorize: ({ actorKey }) => actorKey[0] === "tenant-a",
});
let runningClient;
const handle = () => runningClient.jobs.getOrCreate(["tenant-a", "jobs"]);
const transport = {
	limits: () => handle().limits(),
	enqueue: (input) => handle().enqueue(input),
	dequeue: (input) => handle().dequeue(input),
	complete: (input) => handle().complete(input),
	release: (input) => handle().release(input),
	extendLease: (input) => handle().extendLease(input),
};
let scopeValid = true;
const app = createRivetHttpWitQueueApplication({
	actorName: "web",
	queue,
	transport,
	now: Date.now,
	maxInFlight: 2,
	timeoutMs: 5000,
	verifyScope: (claim) =>
		scopeValid && claim.queue === queue && claim.transport === transport,
	authorizeHttp: ({ actorKey }) => actorKey[0] === "tenant-a",
	authorizeQueue: () => true,
	application: (host) => async () => {
		const expiresAtMs = Date.now() + 60_000;
		const result = await host.enqueue({
			operation: {
				id: `v1.${expiresAtMs}.abcdefghijklmn01`,
				expiresAtMs: BigInt(expiresAtMs),
			},
			message: {
				idempotencyKey: "job",
				body: new Uint8Array([0, 255, 7]),
				attributes: [{ key: "kind", value: "example" }],
			},
		});
		const directory = process.env.HOBO_QUEUE_COMPONENT_DIR;
		if (!directory) throw new Error("queue component directory missing");
		const { instantiate } = await import(
			pathToFileURL(join(directory, "probe.js")).href
		);
		const factory = (imports) =>
			instantiate(
				async (name) =>
					WebAssembly.compile(await readFile(join(directory, name))),
				imports,
			);
		const digest = `sha256:${createHash("sha256")
			.update(await readFile(join(directory, "..", "queue.wasm")))
			.digest("hex")}`;
		const component = {
			digest,
			imports: ["hobo:queue/queue@0.1.0"],
			instantiate: factory,
		};
		const started = await instantiateBindleQueueAsync(host, {
			component,
			verify: (candidate, actual) =>
				candidate.digest === digest &&
				candidate.instantiate === factory &&
				actual === host,
		});
		if (started.status !== "started")
			throw new Error(`queue component startup ${started.status}`);
		const instance = started.value;
		return Response.json({
			...result,
			component: await instance.run(BigInt(expiresAtMs)),
		});
	},
});
const registry = setup({
	use: { jobs: queue.actor, web: app.http.actor },
	noWelcome: true,
	endpoint: publicUrl,
	token,
	startEngine: false,
	httpHost: "127.0.0.1",
	httpPort,
	shutdown: { gracePeriodMs: 2000, disableSignalHandlers: true },
});
try {
	const { client } = await setupTest(
		{
			onTestFinished(callback) {
				callbacks.push(callback);
			},
		},
		registry,
	);
	runningClient = client;
	const web = client.web.getOrCreate(["tenant-a"]);
	const response = await web.fetch("/");
	const responseBody = await response.json();
	if (
		response.status !== 200 ||
		responseBody.tag !== "committed" ||
		responseBody.component !== "invalid-request:committed:component-job"
	)
		throw new Error(
			`HTTP application or component did not enqueue through the Rivet queue: ${JSON.stringify(responseBody)}`,
		);
	const denied = await client.web.getOrCreate(["tenant-b"]).fetch("/");
	if (denied.status !== 403)
		throw new Error("HTTP actor accepted another tenant");
	const expiresAtMs = Date.now() + 60_000;
	const outcome = await app.host.dequeue({
		operation: {
			id: `v1.${expiresAtMs}.abcdefghijklmn02`,
			expiresAtMs: BigInt(expiresAtMs),
		},
		maxMessages: 1,
		visibilityTimeoutMs: 100n,
	});
	if (outcome.tag !== "unknown")
		throw new Error("enqueue-only application could dequeue");
	scopeValid = false;
	const revoked = await web.fetch("/");
	if (revoked.status === 200)
		throw new Error("revoked queue scope remained available");
} catch (error) {
	process.stderr.write(`Rivet engine log:\n${engine.log}\n`);
	throw error;
} finally {
	try {
		for (const callback of callbacks)
			await shutdownWithin("test context", () => callback());
		await shutdownWithin("registry", () => registry.shutdown());
	} finally {
		await engine.stop();
	}
}

await new Promise((resolve, reject) =>
	process.stdout.write("rivet-http-wit-queue-live-ok", (error) =>
		error ? reject(error) : resolve(),
	),
);
process.exit(0);
