import { Pool, type Providers } from "@alchemy.run/rivet";
import { mapBindleToAlchemy } from "@hobo/iac-alchemy/bindle";
import { existingExternalConnection } from "@hobo/iac-alchemy/existing-connection";
import { createRivetSchedulerActor } from "@hobo/runtime-rivet";
import { inMemoryState } from "alchemy";
import * as Output from "alchemy/Output";
import type { Stack } from "alchemy/Stack";
import { StackContext } from "alchemy/StackContext";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { setup } from "rivetkit";
import { expect, it } from "vitest";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import { sessionReplay } from "../../../../core/bindles/src/session-replay.js";
import {
	bindRivetBindleMessagingEntrypoint,
	createRivetBindleMessagingApplication,
} from "../src/rivet-bindle-messaging.js";
import { createRivetBindleMessagingMappers } from "../src/rivet-bindle-messaging-mapper.js";
import {
	createRivetExternalPoolMappers,
	rivetExternalEnvironmentKey,
	verifyRivetExternalEnvironment,
} from "../src/rivet-external-pool-mapper.js";
import { fixtureProviders } from "./support/preview-fixture.js";

it("builds an external connection before a pool shared by two scheduled resources", async () => {
	const digest = `sha256:${"a".repeat(64)}`;
	const definition = bindle("shop", (b) => {
		const alpha = b.schedule();
		const beta = b.schedule();
		const zulu = b.external({
			endpoints: { api: "https://catalog.example/v1" },
		});
		return {
			alpha,
			beta,
			zulu,
			web: b
				.web()
				.with(sessionReplay({ enabled: false }))
				.dependsOn(alpha, beta, zulu),
		};
	});
	const scheduler = (name: string) =>
		createRivetSchedulerActor({
			actorName: name,
			semanticDigest: digest,
			maxSchedules: 4,
			maxInFlight: 2,
			authorize: () => true,
			verifyFire: () => true,
			onFire: () => {},
		});
	const alpha = scheduler("alpha");
	const beta = scheduler("beta");
	const transport = {
		cron: async () => ({
			tag: "denied" as const,
			val: "unsupported" as const,
		}),
		every: async () => ({
			tag: "denied" as const,
			val: "unavailable" as const,
		}),
	};
	const environment: Record<string, string | undefined> = {};
	const app = createRivetBindleMessagingApplication({
		mode: "topicless",
		actorName: "web",
		environmentDigest: digest,
		verifyScope: () => true,
		authorize: () => true,
		bindle: {
			bindleName: definition.name,
			applicationName: "web",
			resources: definition.resources,
			edges: definition.edges,
			bindings: [],
		},
		queues: [],
		schedules: [
			{
				resourceName: "alpha",
				scheduler: alpha,
				transport,
				maxInFlight: 2,
				timeoutMs: 1000,
			},
			{
				resourceName: "beta",
				scheduler: beta,
				transport,
				maxInFlight: 2,
				timeoutMs: 1000,
			},
		],
		verifySchedule: () => true,
		verifyExternal: (claim) =>
			verifyRivetExternalEnvironment(claim, environment),
		now: () => 1000,
		verifyQueue: () => true,
		application:
			(_queues, _documents, _kv, _buckets, _jobs, schedules, externals) =>
			async () =>
				Response.json({
					external: externals.external("zulu"),
					schedule: await schedules
						.scheduler("alpha")
						.every({ scheduleId: "nightly", everyMs: 5000n }),
				}),
	});
	const registry = setup({
		use: {
			web: app.application.http.actor,
			alpha: alpha.actor,
			beta: beta.actor,
		},
		noWelcome: true,
	});
	const sourceDigest = `sha256:${"b".repeat(64)}`;
	const source = {
		main: "/src/main.ts",
		resourceName: "web",
		kind: "web" as const,
		actorName: "web",
		sourceDigest,
		sourceFence: {
			sourceDigest,
			environmentDigest: digest,
			proofRef: "host:source",
			verify: () => true,
		},
		registry,
		binding: app.application.http,
		verifySource: () => true,
	};
	let actualHost: object | undefined;
	let changeHost = false;
	const createPoolHost = Effect.gen(function* () {
		const context = yield* Effect.context<Providers | Stack>();
		const host = {
			deployExternal: ({ id, main }: { id: string; main: string }) =>
				Effect.gen(function* () {
					const pool = yield* Pool("Nodes", {
						endpoint: "https://rivet.test",
						token: Redacted.make("token"),
						namespace: "shop",
					});
					yield* pool.bind(id, {
						durableObjects: [
							{ name: id, module: main, handler: "", external: true },
						],
					});
					if (changeHost)
						Object.defineProperty(host, "deployCrate", {
							value: () => Effect.void,
							enumerable: true,
							configurable: true,
							writable: true,
						});
				}).pipe(Effect.provide(context)),
			deployDockerfile: () => Effect.void,
			deployCrate: () => Effect.void,
		};
		actualHost = host;
		return host;
	});
	const verifiedHosts: object[] = [];
	const mapperOptions = {
		application: app,
		source,
		poolDigest: `sha256:${"c".repeat(64)}`,
		isolationDigest: `sha256:${"d".repeat(64)}`,
		poolHost: {
			deployExternal: () => Effect.void,
			deployDockerfile: () => Effect.void,
			deployCrate: () => Effect.void,
		},
		verifyPool: ({ poolHost }: { poolHost: object }) => {
			verifiedHosts.push(poolHost);
			return true;
		},
		externalPool: {
			resourceTypes: ["Rivet.DurableObject", "Rivet.Pool"],
			createPoolHost,
			verifyPool: () => true,
		},
	};
	expect(() =>
		createRivetExternalPoolMappers({
			source,
			application: app,
			...mapperOptions.externalPool,
		}),
	).toThrow("BINDLE_GRAPH_UNSUPPORTED");
	const mappers = createRivetBindleMessagingMappers(mapperOptions);
	const missingExternalPool = { ...mapperOptions };
	Object.defineProperty(missingExternalPool, "externalPool", {
		value: undefined,
		enumerable: true,
	});
	expect(() => createRivetBindleMessagingMappers(missingExternalPool)).toThrow(
		"BINDLE_GRAPH_UNSUPPORTED",
	);
	const connection = existingExternalConnection("Partner.Catalog", {
		check: Effect.void,
		timeoutMs: 1000,
		verify: () => true,
	});
	const deployed = bindRivetBindleMessagingEntrypoint(definition, app);
	const stack = {
		name: "Shop",
		stage: "test",
		resources: {},
		bindings: {},
		actions: {},
	};
	const providers = fixtureProviders("web", "https://rivet.test", "shop");
	const result = await Effect.runPromise(
		mapBindleToAlchemy(
			deployed,
			{ ...mappers, external: connection.mapping },
			{ assessRequirements: () => ({ status: "supported" }) },
		).pipe(
			Effect.provideService(StackContext, stack),
			Effect.provide(Layer.merge(providers, connection.providers())),
		),
	);
	expect(result.primary.alpha).toBe(result.primary.beta);
	expect(actualHost).toBeDefined();
	expect(verifiedHosts).toContain(actualHost);
	expect(result.primary.alpha).toBe(result.primary.web);
	expect(result.resources.map((resource) => resource.Type).sort()).toEqual([
		"Partner.Catalog",
		"Rivet.DurableObject",
		"Rivet.Pool",
	]);
	expect(Object.keys(Output.upstreamAny(stack.bindings))).toContain("zulu");
	const claim = app.externals.claims[0];
	if (!claim) throw new Error("external claim missing");
	const key = rivetExternalEnvironmentKey(claim);
	const poolBindings = Object.getOwnPropertyDescriptor(
		stack.bindings,
		"Nodes",
	)?.value;
	const externalBinding = poolBindings?.find(
		(entry: { sid: string }) => entry.sid === "hobo-external-dependencies",
	);
	const binding = externalBinding?.data?.env?.[key];
	environment[key] = await Effect.runPromise(
		Output.evaluate(binding, { zulu: { reachable: true } }).pipe(
			Effect.provide(inMemoryState()),
		),
	);
	const handler = app.application.http.entrypoint();
	const response = await (
		await handler(new Request("https://shop.example"))
	).json();
	expect(response).toEqual({
		external: {
			status: "ok",
			endpoints: { api: "https://catalog.example/v1" },
		},
		schedule: { tag: "denied", val: "unavailable" },
	});
	environment[key] = "unavailable";
	const denied = await (
		await handler(new Request("https://shop.example"))
	).json();
	expect(denied.external).toEqual({ status: "denied", reason: "unavailable" });
	const denyingHost = {
		...mapperOptions.externalPool,
		verifyPool: () => false,
	};
	const rejected = createRivetBindleMessagingMappers({
		...mapperOptions,
		externalPool: denyingHost,
	});
	denyingHost.verifyPool = () => true;
	await expect(
		Effect.runPromise(
			mapBindleToAlchemy(
				deployed,
				{ ...rejected, external: connection.mapping },
				{ assessRequirements: () => ({ status: "supported" }) },
			).pipe(
				Effect.provideService(StackContext, {
					name: "Shop",
					stage: "test",
					resources: {},
					bindings: {},
					actions: {},
				}),
				Effect.provide(Layer.merge(providers, connection.providers())),
			),
		),
	).rejects.toThrow("BINDLE_GRAPH_UNSUPPORTED");
	changeHost = true;
	const changedHost = createRivetBindleMessagingMappers(mapperOptions);
	await expect(
		Effect.runPromise(
			mapBindleToAlchemy(
				deployed,
				{ ...changedHost, external: connection.mapping },
				{ assessRequirements: () => ({ status: "supported" }) },
			).pipe(
				Effect.provideService(StackContext, {
					name: "Shop",
					stage: "test",
					resources: {},
					bindings: {},
					actions: {},
				}),
				Effect.provide(Layer.merge(providers, connection.providers())),
			),
		),
	).rejects.toThrow("BINDLE_GRAPH_UNSUPPORTED");
});
