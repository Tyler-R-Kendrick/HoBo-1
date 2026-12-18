import { DurableObjectResource, Providers } from "@alchemy.run/rivet";
import { mapBindleToAlchemy } from "@hobo/iac-alchemy/bindle";
import { createRivetJobActor, createRivetJobClient } from "@hobo/runtime-rivet";
import * as Provider from "alchemy/Provider";
import { StackContext } from "alchemy/StackContext";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { setup } from "rivetkit";
import { setupTest } from "rivetkit/test";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import { sessionReplay } from "../../../../core/bindles/src/session-replay.js";
import { createRivetJobMapper } from "../src/rivet-job-mapper.js";
import { startFixtureEngine } from "./support/rivet-test-engine.js";

const MAX_ATTEMPTS = 3;
const token = "local-test-token";
let runCount = 0;
const job = createRivetJobActor({
	actorName: "jobs",
	semanticDigest: `sha256:${"a".repeat(64)}`,
	maxAttempts: 4,
	maxInFlight: 4,
	authorize: () => true,
	verifyRun: () => true,
	run: (_context, input) => {
		if (
			input.attemptId !== "attempt_1234567890123456" ||
			input.payload[0] !== 7
		)
			throw new Error("incorrect job payload");
		runCount++;
	},
});

for (let attempt = 1; ; attempt++) {
	const engine = await startFixtureEngine(token, 1, attempt);
	const publicUrl = engine.endpoint;
	const httpPort = engine.httpPort();

	const callbacks = [];
	const registry = setup({
		use: { jobs: job.actor },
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
			main: "/src/job-main.ts",
			resourceName: "jobs",
			bindleName: "shop",
			sourceDigest,
			sourceFence: {
				sourceDigest,
				environmentDigest: job.semanticDigest,
				proofRef: "host:job",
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
			binding: job,
			verifySource: (claim) =>
				claim.binding === job && claim.registry === registry,
		};
		const providers = Layer.effect(
			Providers,
			Provider.collection([DurableObjectResource]),
		).pipe(
			Layer.provide(
				Provider.succeed(DurableObjectResource, {
					reconcile: () =>
						Effect.succeed({
							name: "jobs",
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
				bindle("shop", (b) => ({
					jobs: b
						.job()
						.with(sessionReplay({ enabled: false }))
						.allow("submit"),
				})),
				{ job: createRivetJobMapper(source) },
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
			throw new Error("incorrect Alchemy job mapping");
		const { client } = await setupTest(
			{
				onTestFinished(callback) {
					callbacks.push(callback);
				},
			},
			registry,
		);
		const handle = client.jobs.getOrCreate(["test"]);
		const port = createRivetJobClient({
			binding: job,
			transport: { submit: (input) => handle.submit(input) },
			maxInFlight: 2,
			timeoutMs: 10_000,
			verify: () => true,
		});
		const input = {
			attemptId: "attempt_1234567890123456",
			payload: new Uint8Array([7]),
		};
		const accepted = await port.submit(input);
		if (
			accepted.status !== "accepted" ||
			accepted.attemptId !== input.attemptId
		)
			throw new Error(
				`native job submission failed: ${JSON.stringify(accepted)}`,
			);
		const duplicate = await port.submit(input);
		if (
			duplicate.status !== "accepted" ||
			duplicate.receipt !== accepted.receipt
		)
			throw new Error(
				`native job deduplication failed: ${JSON.stringify(duplicate)}`,
			);
		const conflict = await port.submit({
			...input,
			payload: new Uint8Array([8]),
		});
		if (conflict.status !== "rejected" || conflict.code !== "invalid-argument")
			throw new Error(`job conflict not detected: ${JSON.stringify(conflict)}`);
		const deadline = Date.now() + 20_000;
		while (runCount === 0 && Date.now() < deadline)
			await new Promise((resolve) => setTimeout(resolve, 100));
		if (runCount !== 1)
			throw new Error(`native job handler ran ${runCount} times`);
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
		process.stdout.write("rivet-alchemy-job-live-ok");
		break;
	}
	const retryable = String(failure).includes("EADDRINUSE");
	if (!retryable || attempt === MAX_ATTEMPTS) {
		process.stderr.write(`Rivet engine log:\n${engine.log}\n`);
		throw failure;
	}
}
