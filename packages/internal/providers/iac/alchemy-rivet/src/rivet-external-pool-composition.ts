/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-reflect-apply */
import { types } from "node:util";
import type { Pool, Providers } from "@alchemy.run/rivet";
import { PoolHost } from "@alchemy.run/rivet/Host";
import type {
	AlchemyPrimitiveInput,
	AlchemyPrimitiveMapper,
} from "@hobo/iac-alchemy/bindle-contract";
import { supportNames } from "@hobo/iac-alchemy/bindle-contract";
import { AlchemyIacError } from "@hobo/iac-alchemy/errors";
import { existingExternalReachability } from "@hobo/iac-alchemy/existing-connection";
import type { BindleExternalClaim } from "@hobo/runtime-core/bindle-external-host";
import * as Output from "alchemy/Output";
import { isResource, type ResourceLike } from "alchemy/Resource";
import type { Stack } from "alchemy/Stack";
import { StackContext } from "alchemy/StackContext";
import * as Effect from "effect/Effect";
import {
	bindRivetHttpSource,
	createRivetPrimitiveMappers,
	type RivetHttpSource,
} from "./rivet.js";
import {
	inspectRivetBindleMessagingApplication,
	type RivetBindleMessagingApplication,
	type RivetTopiclessHttpApplication,
} from "./rivet-bindle-messaging.js";
import { everyBounded } from "./rivet-bounded-array.js";
import {
	inspectRivetRegistry,
	isRivetSynchronousTrue,
} from "./rivet-composition-support.js";
import {
	encodeExternalEnvironment,
	rivetExternalEnvironmentKey,
} from "./rivet-external-environment.js";
import {
	isRivetHttpTopicBusApplication,
	type RivetHttpTopicBusApplication,
} from "./rivet-http-topic-bus.js";
import { rejectUnclaimedDockerfile } from "./rivet-pool-deployment.js";
import type { RivetHttpEntrypoint } from "./rivet-runtime.js";
import { rivetOwnData } from "./rivet-source-boundary.js";

function invalid(): never {
	throw new AlchemyIacError(
		"BINDLE_GRAPH_UNSUPPORTED",
		"the external dependencies do not match a verified Rivet pool and application",
	);
}

export interface RivetExternalPoolOptions<Services> {
	readonly source: RivetHttpSource<RivetHttpEntrypoint>;
	readonly application: RivetBindleMessagingApplication<
		RivetTopiclessHttpApplication | RivetHttpTopicBusApplication
	>;
	readonly resourceTypes: readonly string[];
	readonly createPoolHost: Effect.Effect<PoolHost["Service"], never, Services>;
	readonly verifyPool: (
		claim: Readonly<{
			source: RivetHttpSource<RivetHttpEntrypoint>;
			pool: Pool;
			poolHost: PoolHost["Service"];
			resources: readonly ResourceLike[];
			externals: readonly BindleExternalClaim[];
		}>,
	) => boolean;
}

export function capturePoolHostOptions<Services>(
	options: Omit<RivetExternalPoolOptions<Services>, "source" | "application">,
) {
	type Options = RivetExternalPoolOptions<Services>;
	const createPoolHost = rivetOwnData<Options["createPoolHost"]>(
		options,
		"createPoolHost",
	);
	const verifyPool = rivetOwnData<Options["verifyPool"]>(options, "verifyPool");
	const resourceTypes = supportNames(
		rivetOwnData(options, "resourceTypes"),
		true,
	);
	if (
		!createPoolHost ||
		types.isProxy(createPoolHost) ||
		!Effect.isEffect(createPoolHost) ||
		typeof verifyPool !== "function" ||
		types.isProxy(verifyPool) ||
		!resourceTypes ||
		resourceTypes.length > 32 ||
		!resourceTypes.includes("Rivet.DurableObject") ||
		!resourceTypes.includes("Rivet.Pool")
	)
		return invalid();
	return Object.freeze({ createPoolHost, verifyPool, resourceTypes });
}

export function composeExternalPool<Requirements, Services>(
	options: RivetExternalPoolOptions<Services>,
	mode: "external-only" | "composed",
) {
	type Options = RivetExternalPoolOptions<Services>;
	const { createPoolHost, verifyPool, resourceTypes } =
		capturePoolHostOptions(options);
	const rawSource = rivetOwnData<Options["source"]>(options, "source");
	const app = rivetOwnData<Options["application"]>(options, "application");
	if (!rawSource || !app || Reflect.ownKeys(options).length !== 5)
		return invalid();
	const source = bindRivetHttpSource(rawSource);
	const captured = inspectRivetBindleMessagingApplication(app);
	if (
		!captured ||
		captured.externals.length === 0 ||
		(mode === "external-only" &&
			(isRivetHttpTopicBusApplication(app.application) ||
				captured.topics.length > 0 ||
				captured.queues.length > 0 ||
				captured.documents.length > 0 ||
				captured.kv.length > 0 ||
				captured.buckets.length > 0 ||
				captured.jobs.length > 0 ||
				captured.schedules.length > 0)) ||
		source.binding !== app.application.http ||
		source.resourceName !== captured.applicationName
	)
		return invalid();
	const base = createRivetPrimitiveMappers<RivetHttpEntrypoint, Requirements>(
		source,
	);
	const names = Object.freeze(
		captured.externals.map((claim) => claim.grant.resourceName).sort(),
	);
	const matchesApplication = () => {
		try {
			const registry = inspectRivetRegistry(source.registry);
			const application = app.application;
			const bus = isRivetHttpTopicBusApplication(application)
				? application.bus
				: undefined;
			return (
				inspectRivetBindleMessagingApplication(app) === captured &&
				source.sourceFence.environmentDigest ===
					(bus?.semanticDigest ?? captured.environmentDigest) &&
				registry?.names.length ===
					1 +
						Number(bus !== undefined) +
						captured.queues.length +
						captured.documents.length +
						captured.kv.length +
						captured.buckets.length +
						captured.jobs.length +
						captured.schedules.length &&
				registry.actor(source.actorName) === application.http.actor &&
				(bus === undefined || registry.actor(bus.actorName) === bus.actor) &&
				everyBounded(
					captured.queues,
					({ queue }) => registry.actor(queue.actorName) === queue.actor,
				) &&
				everyBounded(
					captured.documents,
					({ document }) =>
						registry.actor(document.actorName) === document.actor,
				) &&
				everyBounded(
					captured.kv,
					({ storage }) => registry.actor(storage.actorName) === storage.actor,
				) &&
				everyBounded(
					captured.buckets,
					({ storage }) => registry.actor(storage.actorName) === storage.actor,
				) &&
				everyBounded(
					captured.jobs,
					({ job }) => registry.actor(job.actorName) === job.actor,
				) &&
				everyBounded(
					captured.schedules,
					({ scheduler }) =>
						registry.actor(scheduler.actorName) === scheduler.actor,
				)
			);
		} catch {
			return false;
		}
	};
	const validate = (
		input: AlchemyPrimitiveInput<RivetHttpEntrypoint, Requirements>,
	) => {
		if (
			!matchesApplication() ||
			input.bindleName !== captured.bindleName ||
			input.declaration.name !== captured.applicationName ||
			input.declaration.kind !== source.kind ||
			input.entrypoint !== app.application.http.entrypoint ||
			JSON.stringify(Object.keys(input.dependencyDeclarations).sort()) !==
				JSON.stringify(names) ||
			input.declaration.dependsOn.length !== names.length ||
			input.declaration.dependsOn.some((kind) => kind !== "external")
		)
			return invalid();
		for (const name of names) {
			const declaration = input.dependencyDeclarations[name];
			if (
				declaration?.kind !== "external" ||
				declaration.stableId !== `external:${name}` ||
				declaration.dependsOn.length ||
				declaration.declaredAllow.length ||
				!app.externals.matchesDeclaration(name, declaration.annotations)
			)
				return invalid();
		}
		base[source.kind].validate({
			...input,
			declaration: { ...input.declaration, dependsOn: [] },
			dependencyDeclarations: {},
		});
	};
	const mapper: AlchemyPrimitiveMapper<
		RivetHttpEntrypoint,
		Requirements,
		Providers | Services | Stack
	> = Object.freeze({
		resourceTypes,
		operations: base[source.kind].operations,
		annotations: base[source.kind].annotations,
		bindsEntrypoint: true,
		limitations: Object.freeze([
			"The application binds only verified external dependencies; other resource kinds need a separate mapping.",
			"The host must attest the pool, hosting resources, runtime environment and financial inventory.",
		]),
		validate,
		build: (
			input: Parameters<
				AlchemyPrimitiveMapper<
					RivetHttpEntrypoint,
					Requirements,
					Providers | Services | Stack
				>["build"]
			>[0],
		) =>
			Effect.gen(function* () {
				validate(input);
				if (
					JSON.stringify(Object.keys(input.dependencies).sort()) !==
					JSON.stringify(names)
				)
					return invalid();
				const values: Record<string, Output.Output<string>> = Object.create(
					null,
				);
				for (const claim of captured.externals) {
					const name = claim.grant.resourceName;
					const dependency = input.dependencies[name];
					const declaration = input.dependencyDeclarations[name];
					if (!dependency || !declaration) return invalid();
					const reachable = existingExternalReachability(dependency, {
						bindleName: input.bindleName,
						declaration,
						requirements: input.requirements,
						entrypoint: undefined,
						dependencyDeclarations: {},
					});
					values[rivetExternalEnvironmentKey(claim)] = reachable.pipe(
						Output.map((ok) => encodeExternalEnvironment(claim, ok)),
					);
				}
				const stack = yield* StackContext;
				const prior = new Set(Object.keys(stack.resources));
				const host = yield* createPoolHost;
				const deployExternal = rivetOwnData<
					PoolHost["Service"]["deployExternal"]
				>(host, "deployExternal");
				const deployCrate = rivetOwnData<PoolHost["Service"]["deployCrate"]>(
					host,
					"deployCrate",
				);
				if (
					typeof deployExternal !== "function" ||
					typeof deployCrate !== "function" ||
					types.isProxy(deployExternal) ||
					types.isProxy(deployCrate)
				)
					return invalid();
				const hostUnchanged = () =>
					rivetOwnData(host, "deployExternal") === deployExternal &&
					rivetOwnData(host, "deployCrate") === deployCrate;
				const stableHost: PoolHost["Service"] = Object.freeze({
					deployExternal: (value) =>
						Reflect.apply(deployExternal, host, [value]),
					deployDockerfile: rejectUnclaimedDockerfile,
					deployCrate: (value) => Reflect.apply(deployCrate, host, [value]),
				});
				const mapped = yield* base[source.kind]
					.build({
						...input,
						declaration: { ...input.declaration, dependsOn: [] },
						dependencyDeclarations: {},
						dependencies: {},
					})
					.pipe(Effect.provideService(PoolHost, stableHost));
				if (!hostUnchanged()) return invalid();
				const resources = Object.keys(stack.resources)
					.filter((name) => !prior.has(name))
					.map((name) => stack.resources[name])
					.filter(isResource);
				const pools = resources.filter(
					(resource) => resource.Type === "Rivet.Pool",
				);
				if (
					resources.length < 2 ||
					resources.length > 256 ||
					pools.length !== 1 ||
					!resources.includes(mapped.primary) ||
					resources.some((resource) => !resourceTypes.includes(resource.Type))
				)
					return invalid();
				const candidate = pools[0];
				if (!candidate) return invalid();
				// oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion
				const pool = candidate as Pool;
				if (typeof pool.bind !== "function") return invalid();
				const bindings = stack.bindings[pool.FQN] ?? [];
				if (
					!bindings.some(
						({ data }) =>
							Array.isArray(data?.durableObjects) &&
							data.durableObjects.some(
								(object: {
									name?: string;
									module?: string;
									external?: boolean;
								}) =>
									object.name === source.resourceName &&
									object.module === source.main &&
									object.external === true,
							),
					)
				)
					return invalid();
				const frozenResources = Object.freeze(resources);
				const attestation = Object.freeze({
					source,
					pool,
					poolHost: host,
					resources: frozenResources,
					externals: captured.externals,
				});
				const verified = () => {
					try {
						return (
							hostUnchanged() &&
							isRivetSynchronousTrue(verifyPool(attestation)) &&
							hostUnchanged()
						);
					} catch {
						return false;
					}
				};
				if (!verified()) return invalid();
				yield* pool.bind("hobo-external-dependencies", { env: values });
				if (!matchesApplication() || !verified()) return invalid();
				return {
					primary: mapped.primary,
					resources: frozenResources,
					boundDependencies: names,
					boundEntrypoint: app.application.http.entrypoint,
				};
			}),
	});
	return Object.freeze({ [source.kind]: mapper });
}
/* oxlint-enable anti-slop/no-runtime-typeof, anti-slop/no-reflect-apply */
