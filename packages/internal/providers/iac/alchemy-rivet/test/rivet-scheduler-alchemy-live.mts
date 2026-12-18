import { DurableObjectResource, Providers } from "@alchemy.run/rivet";
import { parseScheduleId } from "@hobo/core";
import { mapBindleToAlchemy } from "@hobo/iac-alchemy/bindle";
import {
	createRivetSchedulerActor,
	createRivetSchedulerClient,
} from "@hobo/runtime-rivet";
import * as Provider from "alchemy/Provider";
import { StackContext } from "alchemy/StackContext";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { setup } from "rivetkit";
import { setupTest } from "rivetkit/test";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import { createRivetSchedulerMapper } from "../src/rivet-scheduler-mapper.js";
import { startFixtureEngine } from "./support/rivet-test-engine.js";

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

for (let attempt = 1; ; attempt++) {
	const engine = await startFixtureEngine(token, 1, attempt);
	const publicUrl = engine.endpoint;
	const httpPort = engine.httpPort();

	const callbacks = [];
	const registry = setup({
		use: { scheduler: scheduler.actor },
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
		const sourceDigest = `sha256:${"a".repeat(64)}`;
		const source = {
			main: "/src/scheduler-main.ts",
			resourceName: "scheduler",
			bindleName: "shop",
			sourceDigest,
			sourceFence: {
				sourceDigest,
				environmentDigest: scheduler.semanticDigest,
				proofRef: "host:scheduler",
				verify: () => true,
			},
			poolDigest: `sha256:${"b".repeat(64)}`,
			isolationDigest: `sha256:${"c".repeat(64)}`,
			poolHost: {
				deployExternal: () => Effect.void,
				deployDockerfile: () => Effect.void,
				deployCrate: () => Effect.void,
			},
			registry,
			binding: scheduler,
			verifySource: (claim) =>
				claim.binding === scheduler && claim.registry === registry,
		};
		const providers = Layer.effect(
			Providers,
			Provider.collection([DurableObjectResource]),
		).pipe(
			Layer.provide(
				Provider.succeed(DurableObjectResource, {
					reconcile: () =>
						Effect.succeed({
							name: "scheduler",
							pool: "pool",
							endpoint: publicUrl,
							namespace: "test",
							token: undefined,
						}),
					delete: () => Effect.void,
				}),
			),
		);
		const mapped = await Effect.runPromise(
			mapBindleToAlchemy(
				bindle("shop", (b) => ({ scheduler: b.schedule() })),
				{ schedule: createRivetSchedulerMapper(source) },
				{ assessRequirements: () => ({ status: "supported" }) },
			).pipe(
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
			mapped.resources[0]?.Type !== "Rivet.DurableObject"
		)
			throw new Error("incorrect Alchemy schedule mapping");
		const { client } = await setupTest(
			{
				onTestFinished(callback) {
					callbacks.push(callback);
				},
			},
			registry,
		);
		const handle = client.scheduler.getOrCreate(["test"]);
		const schedulerPort = createRivetSchedulerClient({
			binding: scheduler,
			transport: {
				every: (input) => handle.every(input),
				cron: (input) => handle.cron(input),
			},
			maxInFlight: 2,
			timeoutMs: 10_000,
			verify: () => true,
		});
		const id = parseScheduleId("nightly");
		const initial = await schedulerPort.every(id, { everyMs: 5000 });
		if (initial.tag !== "ok" || initial.val.deduped)
			throw new Error(`native registration failed: ${JSON.stringify(initial)}`);
		const duplicate = await schedulerPort.every(id, { everyMs: 5000 });
		if (duplicate.tag !== "ok" || !duplicate.val.deduped)
			throw new Error(
				`native deduplication failed: ${JSON.stringify(duplicate)}`,
			);
		const conflict = await schedulerPort.every(id, { everyMs: 6000 });
		if (conflict.tag !== "denied" || conflict.val !== "conflict")
			throw new Error(`conflict not detected: ${JSON.stringify(conflict)}`);
		if (!schedulerPort.cron) throw new Error("cron capability missing");
		const cronId = parseScheduleId("daily");
		const cron = await schedulerPort.cron(cronId, { expression: "0 3 * * *" });
		if (cron.tag !== "ok" || cron.val.deduped)
			throw new Error(
				`native cron registration failed: ${JSON.stringify(cron)}`,
			);
		const cronDuplicate = await schedulerPort.cron(cronId, {
			expression: "0 3 * * *",
		});
		if (cronDuplicate.tag !== "ok" || !cronDuplicate.val.deduped)
			throw new Error(
				`native cron deduplication failed: ${JSON.stringify(cronDuplicate)}`,
			);
		const crossKind = await schedulerPort.every(cronId, { everyMs: 5000 });
		if (crossKind.tag !== "denied" || crossKind.val !== "conflict")
			throw new Error(
				`cross-kind conflict missing: ${JSON.stringify(crossKind)}`,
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
			for (const callback of callbacks) await callback();
			await registry.shutdown();
		} finally {
			await engine.stop();
		}
	}
	if (failure === undefined) {
		process.stdout.write("rivet-alchemy-scheduler-live-ok");
		break;
	}
	const retryable = String(failure).includes("EADDRINUSE");
	if (!retryable || attempt === MAX_ATTEMPTS) {
		process.stderr.write(`Rivet engine log:\n${engine.log}\n`);
		throw failure;
	}
}
