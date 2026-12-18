import { mapBindleToAlchemy } from "@hobo/iac-alchemy/bindle";
import { createRivetJobActor } from "@hobo/runtime-rivet";
import { StackContext } from "alchemy/StackContext";
import * as Effect from "effect/Effect";
import { setup } from "rivetkit";
import { expect, it } from "vitest";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import { sessionReplay } from "../../../../core/bindles/src/session-replay.js";
import { createRivetHttpJobApplication } from "../src/rivet-http-job.js";
import { createRivetHttpJobMappers } from "../src/rivet-http-job-mapper.js";
import { fixtureProviders } from "./support/preview-fixture.js";

const digest = (value: string) => `sha256:${value.repeat(64)}`;
it("maps a web application and its job dependency to the same Alchemy resource", async () => {
	let valid = true;
	const job = createRivetJobActor({
		actorName: "jobs",
		semanticDigest: digest("d"),
		maxAttempts: 4,
		maxInFlight: 2,
		authorize: () => true,
		verifyRun: () => true,
		run: () => {},
	});
	const transport = {
		async submit(input: { attemptId: string; payload: Uint8Array }) {
			return {
				status: "accepted" as const,
				attemptId: input.attemptId,
				receipt: "receipt-1",
			};
		},
	};
	const application = createRivetHttpJobApplication({
		actorName: "web",
		job,
		transport,
		verifyScope: () => valid,
		authorizeHttp: () => true,
		verifyJob: () => true,
		maxInFlight: 2,
		timeoutMs: 1000,
		application: (port) => async () => {
			const result = await port.submit({
				attemptId: "attempt_1234567890123456",
				payload: new Uint8Array([1]),
			});
			return new Response(result.status);
		},
	});
	const registry = setup({
		use: { web: application.http.actor, jobs: job.actor },
		noWelcome: true,
	});
	const options = {
		bindleName: "shop",
		application,
		source: {
			main: "/src/app-main.ts",
			resourceName: "web",
			kind: "web" as const,
			actorName: "web",
			sourceDigest: digest("a"),
			sourceFence: {
				sourceDigest: digest("a"),
				environmentDigest: job.semanticDigest,
				proofRef: "host:source",
				verify: () => valid,
			},
			registry,
			binding: application.http,
			verifySource: () => valid,
		},
		poolDigest: digest("b"),
		isolationDigest: digest("c"),
		poolHost: {
			deployExternal: () => Effect.void,
			deployDockerfile: () => Effect.void,
			deployCrate: () => Effect.void,
		},
		verifyPool: () => valid,
	};
	const definition = bindle("shop", (b) => {
		const jobs = b
			.job()
			.with(sessionReplay({ enabled: false }))
			.allow("submit");
		return {
			jobs,
			web: b
				.web(application.http.entrypoint)
				.with(sessionReplay({ enabled: false }))
				.dependsOn(jobs),
		};
	});
	const mappers = createRivetHttpJobMappers(options);
	expect(mappers.job.annotations).toEqual(["hobo:session-replay"]);
	const providers = fixtureProviders("web", "https://rivet.test", "test");
	const mapped = await Effect.runPromise(
		mapBindleToAlchemy(definition, mappers, {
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
	expect(mapped.resources).toHaveLength(1);
	expect(mapped.resources[0]?.Type).toBe("Rivet.DurableObject");
	expect(mapped.primary.web).toBe(mapped.primary.jobs);
	expect(
		await (
			await application.http.entrypoint()(new Request("https://example.test"))
		).text(),
	).toBe("accepted");
	const original = transport.submit;
	transport.submit = async (input) => original(input);
	expect(
		await application.port.submit({
			attemptId: "attempt_1234567890123456",
			payload: new Uint8Array(),
		}),
	).toEqual({ status: "rejected", code: "unauthorized" });
	expect(() => createRivetHttpJobMappers(options)).toThrow();
	transport.submit = original;
	valid = false;
	expect(
		await application.port.submit({
			attemptId: "attempt_1234567890123456",
			payload: new Uint8Array(),
		}),
	).toEqual({ status: "rejected", code: "unauthorized" });
	expect(() => createRivetHttpJobMappers(options)).toThrow();
});
