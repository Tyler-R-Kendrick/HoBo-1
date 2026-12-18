import { parseIsoInstant, parseScheduleId } from "@hobo/core";
import { mapBindleToAlchemy } from "@hobo/iac-alchemy/bindle";
import { createRivetSchedulerActor } from "@hobo/runtime-rivet";
import { StackContext } from "alchemy/StackContext";
import * as Effect from "effect/Effect";
import { setup } from "rivetkit";
import { expect, it } from "vitest";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import { sessionReplay } from "../../../../core/bindles/src/session-replay.js";
import { createRivetHttpSchedulerApplication } from "../src/rivet-http-scheduler.js";
import { createRivetHttpSchedulerMappers } from "../src/rivet-http-scheduler-mapper.js";
import { fixtureProviders } from "./support/preview-fixture.js";

const digest = (value: string) => `sha256:${value.repeat(64)}`;
it("maps a web application and its scheduler dependency to the same Alchemy resource", async () => {
	let valid = true;
	const scheduler = createRivetSchedulerActor({
		actorName: "jobs",
		semanticDigest: digest("d"),
		maxSchedules: 4,
		maxInFlight: 2,
		authorize: () => true,
		verifyFire: () => true,
		onFire: () => {},
	});
	const transport = {
		async cron(input: { scheduleId: string; expression: string }) {
			return {
				tag: "ok" as const,
				val: {
					scheduleId: parseScheduleId(input.scheduleId),
					expression: input.expression,
					nextFireAt: parseIsoInstant("2026-06-26T03:00:00.000Z"),
					deduped: false,
				},
			};
		},
		async every(input: { scheduleId: string; everyMs: number }) {
			return {
				tag: "ok" as const,
				val: {
					scheduleId: parseScheduleId(input.scheduleId),
					everyMs: input.everyMs,
					nextFireAt: parseIsoInstant("2026-06-26T00:00:05.000Z"),
					deduped: false,
				},
			};
		},
	};
	const application = createRivetHttpSchedulerApplication({
		actorName: "web",
		scheduler,
		transport,
		verifyScope: () => valid,
		authorizeHttp: () => true,
		verifySchedule: () => true,
		maxInFlight: 2,
		timeoutMs: 1000,
		application: (_port, wit) => async () => {
			const result = await wit.every({ scheduleId: "nightly", everyMs: 5000n });
			return new Response(result.tag);
		},
	});
	const registry = setup({
		use: { web: application.http.actor, jobs: scheduler.actor },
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
				environmentDigest: scheduler.semanticDigest,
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
		const jobs = b.schedule();
		return {
			jobs,
			web: b
				.web(application.http.entrypoint)
				.with(sessionReplay({ enabled: false }))
				.dependsOn(jobs),
		};
	});
	const mappers = createRivetHttpSchedulerMappers(options);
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
	).toBe("ok");
	expect(
		await application.wit.cron({ scheduleId: "daily", expr: "0 3 * * *" }),
	).toMatchObject({
		tag: "ok",
		val: { scheduleId: "daily", expr: "0 3 * * *" },
	});
	const originalCron = transport.cron;
	transport.cron = async (input) => originalCron(input);
	expect(
		await application.wit.cron({ scheduleId: "daily", expr: "0 3 * * *" }),
	).toEqual({ tag: "denied", val: "unavailable" });
	transport.cron = originalCron;
	const original = transport.every;
	transport.every = async (input) => original(input);
	expect(
		await application.wit.every({ scheduleId: "nightly", everyMs: 5000n }),
	).toEqual({ tag: "denied", val: "unavailable" });
	expect(() => createRivetHttpSchedulerMappers(options)).toThrow();
	transport.every = original;
	valid = false;
	expect(
		await application.wit.every({ scheduleId: "nightly", everyMs: 5000n }),
	).toEqual({ tag: "denied", val: "unavailable" });
	expect(() => createRivetHttpSchedulerMappers(options)).toThrow();
});
