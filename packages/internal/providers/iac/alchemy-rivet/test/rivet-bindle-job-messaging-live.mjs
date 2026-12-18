import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	DurableObjectProvider,
	DurableObjectResource,
	Providers,
} from "@alchemy.run/rivet";
import { mapBindleToAlchemy } from "@hobo/iac-alchemy/bindle";
import { instantiateNamedBindleAsync } from "@hobo/runtime-core/bindle-named-component";
import { inMemoryState, Stack } from "alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { createClient } from "rivetkit/client";
import { renderNamedBindleImports } from "../../../../runtime/wit/src/named-bindings.ts";
import { createRivetBindleMessagingMappers } from "../src/rivet-bindle-messaging-mapper.ts";
import { messagingBudget } from "./support/messaging-budget.js";

import {
	capturePoolHost,
	digestPoolSources,
	preparePoolBundle,
} from "./support/pool-fixture.js";
import { startFixtureEngine } from "./support/rivet-test-engine.js";
import { waitForHttpReady } from "./wait-for-http-ready.mts";

const witRoot = fileURLToPath(
	new URL("../../../../runtime/wit/", import.meta.url),
);
const requireFromWit = createRequire(join(witRoot, "package.json"));
const { componentize } = await import(
	pathToFileURL(requireFromWit.resolve("componentize-qjs")).href
);
const { transpile, writeFiles } = await import(
	pathToFileURL(requireFromWit.resolve("@bytecodealliance/jco-transpile")).href
);

async function compileNamedJobs() {
	const imports = renderNamedBindleImports([
		{ name: "worker", kind: "job" },
		{ name: "reports", kind: "job" },
	]);
	const witPath = join(process.cwd(), "named-jobs.wit");
	await writeFile(
		witPath,
		`package hobo:rivet-named-test@0.1.0; world app { ${imports} export run: async func() -> string; }`,
	);
	const source = `import { submit as worker } from 'worker';
import { submit as reports } from 'reports';
export async function run() {
 const attemptId = 'attempt_1234567890123456';
 const first = await worker({attemptId,payload:new Uint8Array([7])});
 const second = await reports({attemptId,payload:new Uint8Array([9])});
 return first.tag + ':' + second.tag;
}`;
	const built = await componentize({
		witPath,
		jsSource: source,
		world: "app",
		stubWasi: true,
	});
	const binary = join(process.cwd(), "named-jobs.wasm");
	const output = join(process.cwd(), "named-jobs-component");
	await writeFile(binary, built.component);
	const compiled = await transpile(binary, {
		name: "jobs",
		instantiation: "async",
		asyncMode: "jspi",
		asyncImports: ["worker#submit", "reports#submit"],
		asyncExports: ["run"],
		wasiShim: false,
	});
	if (
		JSON.stringify(compiled.imports.sort()) !==
		JSON.stringify(["reports", "worker"])
	)
		throw new Error("unexpected named job imports");
	await writeFiles(compiled.files, { baseDir: output });
	const { instantiate } = await import(
		pathToFileURL(join(output, "jobs.js")).href
	);
	const factory = (bindings) =>
		instantiate(
			async (name) => WebAssembly.compile(await readFile(join(output, name))),
			bindings,
		);
	return {
		digest: `sha256:${createHash("sha256").update(built.component).digest("hex")}`,
		imports: ["worker", "reports"],
		instantiate: factory,
	};
}

process.env.HOBO_TEST_TOPIC_EXPIRY = String(Date.now() + 120_000);
const {
	application,
	composition,
	bus,
	deployed,
	registry,
	testRivetToken: token,
} = await import("./fixtures/rivet-bindle-job-messaging-definition.mjs");
const engine = await startFixtureEngine(token, 0);
const publicUrl = engine.endpoint;

let runner;

let client;
let budgetAuthority;
let routeAuthority;
try {
	await waitForHttpReady(publicUrl, engine.child);
	const asset = (path) => fileURLToPath(new URL(path, import.meta.url));
	const main = fileURLToPath(
		new URL("./fixtures/rivet-bindle-job-messaging-main.mjs", import.meta.url),
	);
	const definition = fileURLToPath(
		new URL(
			"./fixtures/rivet-bindle-job-messaging-definition.mjs",
			import.meta.url,
		),
	);
	const runtime = fileURLToPath(
		new URL(
			"../../../runtime/rivet/dist/durable-topic-actor.js",
			import.meta.url,
		),
	);
	const journal = fileURLToPath(
		new URL(
			"../../../../runtime/core/dist/durable-topic-journal.js",
			import.meta.url,
		),
	);
	const reducer = fileURLToPath(
		new URL(
			"../../../../runtime/core/dist/durable-topic-reducer.js",
			import.meta.url,
		),
	);
	const synchronousResult = asset(
		"../../../../runtime/core/dist/synchronous-result.js",
	);
	const topicLog = asset("../../../runtime/rivet/dist/durable-topic-log.js");
	const actorSynchronousResult = asset(
		"../../../runtime/rivet/dist/synchronous-result.js",
	);
	const queueRuntime = asset(
		"../../../runtime/rivet/dist/durable-queue-actor.js",
	);
	const queueHost = asset("../../../../runtime/core/dist/bindle-queue-host.js");
	const localQueueHost = asset(
		"../../../../runtime/core/dist/durable-queue-host.js",
	);
	const remoteQueueHost = asset(
		"../../../../runtime/core/dist/remote-durable-queue-host.js",
	);
	const compositionSource = asset("../src/rivet-bindle-messaging.ts");
	const boundedArray = asset("../src/rivet-bounded-array.ts");
	const jobSources = [
		"../../../runtime/rivet/dist/job-actor.js",
		"../../../runtime/rivet/dist/job-client.js",
		"../../../../runtime/core/dist/bindle-job-host.js",
		"../../../../runtime/core/dist/bindle-job-grants.js",
		"../../../../runtime/core/dist/bindle-resource-grants.js",
		"../../../../runtime/core/dist/job-wit-host.js",
	].map((path) => fileURLToPath(new URL(path, import.meta.url)));
	const hashSources = () =>
		digestPoolSources([
			main,
			definition,
			runtime,
			journal,
			reducer,
			synchronousResult,
			topicLog,
			actorSynchronousResult,
			queueRuntime,
			queueHost,
			localQueueHost,
			remoteQueueHost,
			compositionSource,
			boundedArray,
			...jobSources,
		]);
	const sourceDigest = hashSources();
	const pool = capturePoolHost();
	const poolHost = pool.host;
	const mappers = createRivetBindleMessagingMappers({
		application: composition,
		source: {
			main,
			resourceName: "web",
			kind: process.env.HOBO_TEST_APP_KIND,
			actorName: "web",
			sourceDigest,
			sourceFence: {
				sourceDigest,
				environmentDigest: bus.semanticDigest,
				proofRef: "host:source",
				verify: () => hashSources() === sourceDigest,
			},
			registry,
			binding: application.http,
			verifySource: (claim) =>
				claim.main === main &&
				claim.registry === registry &&
				claim.binding === application.http &&
				hashSources() === sourceDigest,
		},
		poolDigest: `sha256:${"b".repeat(64)}`,
		isolationDigest: `sha256:${"c".repeat(64)}`,
		poolHost,
		verifyPool: () => true,
	});
	let exposureAtReconcile;
	let reconciliations = 0;
	let reconciledResource;
	const providers = Layer.effect(
		Providers,
		Provider.collection([DurableObjectResource]),
	).pipe(
		Layer.provide(
			Provider.effect(
				DurableObjectResource,
				Effect.gen(function* () {
					const actual = yield* Provider.Provider(DurableObjectResource.Type);
					return {
						...actual,
						reconcile: (input) =>
							Effect.gen(function* () {
								reconciliations++;
								const snapshot = budgetAuthority.read("2026-01-02T00:00:00Z");
								exposureAtReconcile = {
									reservedMicros: snapshot.reservedMicros,
									unbounded: snapshot.unboundedExposureCount,
								};
								reconciledResource = yield* actual.reconcile(input);
								return reconciledResource;
							}),
					};
				}),
			).pipe(Layer.provide(DurableObjectProvider())),
		),
	);
	const stack = Stack(
		"Topic",
		{ providers, state: inMemoryState() },
		mapBindleToAlchemy(deployed, mappers, {
			assessRequirements: () => ({ status: "supported" }),
		}).pipe(Effect.map(() => ({}))),
	);
	const budget = messagingBudget(stack, main, sourceDigest);
	budgetAuthority = budget.budgetAuthority;
	routeAuthority = budget.routeAuthority;
	const plan = await budget.preview();
	if (plan.changes !== 1 || pool.main !== main)
		throw new Error("Alchemy selected the wrong pool main");
	if (reconciliations !== 0)
		throw new Error("preview reconciled the Rivet resource");
	const outcome = await budget.admit(() => reconciliations);
	if (
		outcome.admission.status !== "admitted" ||
		outcome.admission.budget.evaluation !== "allowed" ||
		outcome.admission.budget.reservation !== "held" ||
		reconciliations !== 1 ||
		reconciledResource?.name !== "web" ||
		exposureAtReconcile?.reservedMicros !== 1_500_000 ||
		exposureAtReconcile?.unbounded !== 0
	)
		throw new Error("Rivet reconciliation did not hold the priced budget");

	const { bundle, launch } = await preparePoolBundle();
	const runnerEnv = {
		PATH: process.env.PATH,
		NODE_ENV: "test",
		RIVET_ENDPOINT: publicUrl,
		RIVET_POOL: "default",
		HOBO_TEST_TOPIC_EXPIRY: process.env.HOBO_TEST_TOPIC_EXPIRY,
		HOBO_TEST_APP_KIND: process.env.HOBO_TEST_APP_KIND,
	};
	await bundle(pool.main, "node.mjs");
	runner = launch(runnerEnv, "rivet-bindle-messaging-pool-ready", "topic");
	await runner.waitForReady();
	client = createClient({
		endpoint: publicUrl,
		token,
		disableMetadataLookup: true,
	});
	process.env.RIVET_ENDPOINT = publicUrl;
	const component = await compileNamedJobs();
	const worker = composition.jobs.job("worker");
	const reports = composition.jobs.job("reports");
	const started = await instantiateNamedBindleAsync(
		{
			worker: { kind: "job", host: worker },
			reports: { kind: "job", host: reports },
		},
		{
			component,
			verify: (candidate, bindings) =>
				candidate.digest === component.digest &&
				candidate.instantiate === component.instantiate &&
				bindings.worker.host === worker &&
				bindings.reports.host === reports,
		},
	);
	if (
		started.status !== "started" ||
		(await started.value.run()) !== "accepted:accepted"
	)
		throw new Error("named component jobs were not routed to Rivet");
	const actor = client.web.getOrCreate(["tenant-a"]);
	const call = () => actor.fetch("/", { method: "GET" });
	const firstResponse = await call();
	const first = await firstResponse.json();
	const secondResponse = await call();
	const second = await secondResponse.json();
	const denied = await client.web
		.getOrCreate(["tenant-b"])
		.fetch("/", { method: "GET" });
	if (
		firstResponse.status !== 200 ||
		secondResponse.status !== 200 ||
		denied.status !== 403 ||
		first.tag !== "committed" ||
		first.queueTag !== "committed" ||
		first.jobTag !== "accepted" ||
		first.reportTag !== "accepted" ||
		first.messageId !== "order-1" ||
		JSON.stringify(second) !== JSON.stringify(first)
	)
		throw new Error(
			`scoped topic application failed: ${JSON.stringify({ first, second, deniedStatus: denied.status })}`,
		);
	const jobDeadline = Date.now() + 20_000;
	while (
		(!runner.log.includes("rivet-bindle-job-executed") ||
			!runner.log.includes("rivet-bindle-report-executed")) &&
		Date.now() < jobDeadline
	)
		await new Promise((resolve) => setTimeout(resolve, 100));
	if (!runner.log.includes("rivet-bindle-job-executed"))
		throw new Error("native Rivet job was not delivered");
	if (!runner.log.includes("rivet-bindle-report-executed"))
		throw new Error("native Rivet report job was not delivered");
	process.stdout.write("rivet-bindle-job-messaging-live-ok");
} catch (error) {
	process.stderr.write(
		`Rivet engine log:\n${engine.log}\nRivet pool log:\n${runner?.log ?? ""}\n`,
	);
	throw error;
} finally {
	try {
		if (budgetAuthority) budgetAuthority.close();
		if (routeAuthority) routeAuthority.close();
		if (client) await client.dispose();
	} finally {
		await engine.stop(runner?.child, runner?.done);
	}
}
