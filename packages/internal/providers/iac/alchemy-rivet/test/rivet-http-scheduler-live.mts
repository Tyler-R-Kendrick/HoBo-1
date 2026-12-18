import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DurableObjectResource, Providers } from "@alchemy.run/rivet";
import { mapBindleToAlchemy } from "@hobo/iac-alchemy/bindle";
import {
	instantiateSchedulerAsync,
	SCHEDULER_WIT_INTERFACE,
	type SchedulerAsyncImports,
} from "@hobo/runtime-core/scheduler-wit-host";
import {
	createRivetSchedulerActor,
	type RivetSchedulerTransport,
} from "@hobo/runtime-rivet";
import * as Provider from "alchemy/Provider";
import { StackContext } from "alchemy/StackContext";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { setup } from "rivetkit";
import { setupTest } from "rivetkit/test";
import type { TestContext } from "vitest";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import { sessionReplay } from "../../../../core/bindles/src/session-replay.js";
import { createRivetHttpSchedulerApplication } from "../src/rivet-http-scheduler.js";
import { createRivetHttpSchedulerMappers } from "../src/rivet-http-scheduler-mapper.js";
import { startFixtureEngine } from "./support/rivet-test-engine.js";
import { waitForHttpReady } from "./wait-for-http-ready.mjs";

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
const witSource = await readFile(
	join(witRoot, "wit/deps/hobo-scheduler/hobo-scheduler.wit"),
	"utf8",
);
const witPath = join(process.cwd(), "scheduler-probe.wit");
await writeFile(
	witPath,
	`${witSource}\nworld bridge-test { import scheduler; export run: async func() -> string; }\n`,
);
const guest = `import { every } from '${SCHEDULER_WIT_INTERFACE}';
export async function run() {
 const result = await every({ scheduleId: 'nightly', everyMs: 5000n });
 return result.tag === 'ok' ? result.tag + ':' + result.val.deduped : result.tag;
}`;
const built = await componentize({
	witPath,
	jsSource: guest,
	world: "bridge-test",
	stubWasi: true,
});
const binary = join(process.cwd(), "scheduler-probe.wasm");
const compiledDir = join(process.cwd(), "scheduler-component");
await writeFile(binary, built.component);
const compiled = await transpile(binary, {
	name: "probe",
	instantiation: "async",
	asyncMode: "jspi",
	asyncImports: [`${SCHEDULER_WIT_INTERFACE}#every`],
	asyncExports: ["run"],
	wasiShim: false,
});
await writeFiles(compiled.files, { baseDir: compiledDir });
const { instantiate } = await import(
	pathToFileURL(join(compiledDir, "probe.js")).href
);
const factory = (imports: SchedulerAsyncImports) =>
	instantiate(
		async (name: string) =>
			WebAssembly.compile(await readFile(join(compiledDir, name))),
		imports,
	);
const digest = `sha256:${createHash("sha256").update(built.component).digest("hex")}`;
const component = {
	digest,
	imports: [SCHEDULER_WIT_INTERFACE],
	instantiate: factory,
};

const MAX_ATTEMPTS = 3;
const token = "local-test-token";
let fireCount = 0;
const scheduler = createRivetSchedulerActor({
	actorName: "scheduler",
	semanticDigest: `sha256:${"a".repeat(64)}`,
	maxSchedules: 4,
	maxInFlight: 8,
	authorize: () => true,
	verifyFire: () => true,
	onFire: (_context, id, fire) => {
		if (id !== "nightly" || fire.name !== "hobo:nightly")
			throw new Error("incorrect scheduled delivery");
		fireCount++;
	},
});

let invokeScheduler: RivetSchedulerTransport["every"] = async () => {
	throw new Error("scheduler client is not ready");
};
let invokeCron: RivetSchedulerTransport["cron"] = async () => {
	throw new Error("scheduler client is not ready");
};
const transport = {
	cron: (input: Parameters<RivetSchedulerTransport["cron"]>[0]) =>
		invokeCron(input),
	every: (input: Parameters<RivetSchedulerTransport["every"]>[0]) =>
		invokeScheduler(input),
};
const application = createRivetHttpSchedulerApplication({
	actorName: "web",
	scheduler,
	transport,
	verifyScope: () => true,
	authorizeHttp: () => true,
	verifySchedule: () => true,
	maxInFlight: 2,
	timeoutMs: 10_000,
	application: (_port, wit) => async (request) => {
		if (request.url.includes("component")) {
			const started = await instantiateSchedulerAsync(wit, {
				component,
				verify: (candidate, selected) =>
					candidate.digest === digest &&
					candidate.instantiate === factory &&
					selected === wit,
			});
			if (started.status !== "started")
				throw new Error(`scheduler component startup: ${started.status}`);
			return new Response(await started.value.run());
		}
		const everyMs = request.url.includes("conflict") ? 6000n : 5000n;
		const result = await wit.every({ scheduleId: "nightly", everyMs });
		return Response.json(
			result.tag === "ok"
				? { tag: result.tag, deduped: result.val.deduped }
				: result,
		);
	},
});

for (let attempt = 1; ; attempt++) {
	const engine = await startFixtureEngine(token, 1, attempt);
	const publicUrl = engine.endpoint;
	const httpPort = engine.httpPort();

	const callbacks: Array<Parameters<TestContext["onTestFinished"]>[0]> = [];
	const context = {
		onTestFinished(callback: Parameters<TestContext["onTestFinished"]>[0]) {
			callbacks.push(callback);
		},
	} as TestContext;
	const registry = setup({
		use: { scheduler: scheduler.actor, web: application.http.actor },
		noWelcome: true,
		endpoint: publicUrl,
		token,
		startEngine: false,
		httpHost: "127.0.0.1",
		httpPort,
		shutdown: { gracePeriodMs: 2000, disableSignalHandlers: true },
	});
	let failure: unknown;
	try {
		await waitForHttpReady(publicUrl, engine.child);
		const sourceDigest = `sha256:${"a".repeat(64)}`;
		const source = {
			main: "/src/app-main.ts",
			resourceName: "web",
			actorName: "web",
			kind: "web" as const,
			sourceDigest,
			sourceFence: {
				sourceDigest,
				environmentDigest: scheduler.semanticDigest,
				proofRef: "host:scheduler",
				verify: () => true,
			},
			registry,
			binding: application.http,
			verifySource: () => true,
		};
		const mapper = createRivetHttpSchedulerMappers({
			bindleName: "shop",
			application,
			source,
			poolDigest: `sha256:${"b".repeat(64)}`,
			isolationDigest: `sha256:${"c".repeat(64)}`,
			poolHost: {
				deployExternal: () => Effect.void,
				deployDockerfile: () => Effect.void,
				deployCrate: () => Effect.void,
			},
			verifyPool: () => true,
		});
		const providers = Layer.effect(
			Providers,
			Provider.collection([DurableObjectResource]),
		).pipe(
			Layer.provide(
				Provider.succeed(DurableObjectResource, {
					reconcile: () =>
						Effect.succeed({
							name: "web",
							pool: "pool",
							endpoint: publicUrl,
							namespace: "test",
							token: undefined,
						}),
					delete: () => Effect.void,
				}),
			),
		);
		const definition = bindle("shop", (b) => {
			const clock = b.schedule();
			return {
				scheduler: clock,
				web: b
					.web(application.http.entrypoint)
					.with(sessionReplay({ enabled: false }))
					.dependsOn(clock),
			};
		});
		const mapped = await Effect.runPromise(
			mapBindleToAlchemy(definition, mapper, {
				assessRequirements: () => ({ status: "supported" }),
			}).pipe(
				Effect.provideService(StackContext, {
					name: "Shop",
					stage: "test",
					resources: {},
					bindings: {},
					actions: {},
				}),
				Effect.provide(providers),
			),
		);
		if (
			mapped.resources.length !== 1 ||
			mapped.resources[0]?.Type !== "Rivet.DurableObject" ||
			mapped.primary.scheduler !== mapped.primary.web
		)
			throw new Error("incorrect Alchemy application schedule mapping");

		const { client } = await setupTest(context, registry);
		invokeScheduler = (input) =>
			client.scheduler.getOrCreate(["test"]).every(input);
		invokeCron = (input) => client.scheduler.getOrCreate(["test"]).cron(input);
		const web = client.web.getOrCreate(["test"]);
		const first = await (await web.fetch("/")).json();
		if (first.tag !== "ok" || first.deduped)
			throw new Error(
				`application scheduler registration failed: ${JSON.stringify(first)}`,
			);
		const duplicate = await (await web.fetch("/")).json();
		if (duplicate.tag !== "ok" || !duplicate.deduped)
			throw new Error(
				`application scheduler deduplication failed: ${JSON.stringify(duplicate)}`,
			);
		const componentResult = await (await web.fetch("/component")).text();
		if (componentResult !== "ok:true")
			throw new Error(`scheduler component result: ${componentResult}`);
		const conflict = await (await web.fetch("/conflict")).json();
		if (conflict.tag !== "denied" || conflict.val !== "conflict")
			throw new Error(
				`application scheduler conflict was not detected: ${JSON.stringify(conflict)}`,
			);

		const deadline = Date.now() + 20_000;
		while (fireCount === 0 && Date.now() < deadline)
			await new Promise((resolve) => setTimeout(resolve, 100));
		if (fireCount === 0)
			throw new Error(
				"native Rivet schedule did not invoke its application handler",
			);
	} catch (error) {
		failure = error;
	} finally {
		try {
			for (const callback of callbacks) await callback(context);
			await registry.shutdown();
		} finally {
			await engine.stop();
		}
	}
	if (failure === undefined) {
		process.stdout.write("rivet-alchemy-composed-scheduler-live-ok");
		break;
	}
	const retryable = String(failure).includes("EADDRINUSE");
	if (!retryable || attempt === MAX_ATTEMPTS) {
		process.stderr.write(`Rivet engine log:\n${engine.log}\n`);
		throw failure;
	}
}
