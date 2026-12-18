import { types } from "node:util";
import type { Providers } from "@alchemy.run/rivet";
import type {
	AlchemyPrimitiveInput,
	AlchemyPrimitiveMapper,
} from "@hobo/iac-alchemy/bindle-contract";
import { AlchemyIacError } from "@hobo/iac-alchemy/errors";
import {
	createRivetDurableQueueActor,
	createRivetDurableTopicActor,
	createRivetDurableTopicBusActor,
	createRivetJobActor,
	createRivetJobClient,
	createRivetSchedulerActor,
	createRivetSchedulerClient,
	isRivetDurableQueueBinding,
	isRivetDurableTopicBinding,
	isRivetDurableTopicBusBinding,
	isRivetJobBinding,
	isRivetSchedulerBinding,
	RIVET_DURABLE_TOPIC_BUS_CAPABILITIES,
	RIVET_DURABLE_TOPIC_BUS_LIMITS,
	RIVET_DURABLE_TOPIC_LOG_CAPABILITIES,
	RIVET_DURABLE_TOPIC_LOG_LIMITS,
	type RivetDurableQueueBinding,
	type RivetDurableTopicBinding,
	type RivetDurableTopicBusBinding,
} from "@hobo/runtime-rivet";
import * as Effect from "effect/Effect";
import { everyBounded, includesBounded } from "./rivet-bounded-array.js";
import {
	bindRivetStandaloneSource,
	type RivetStandaloneSource,
	rivetStandaloneResource,
} from "./rivet-standalone.js";

export type {
	RivetDurableQueueBinding,
	RivetDurableQueueContext,
	RivetDurableQueueOptions,
	RivetDurableTopicBinding,
	RivetDurableTopicBusBinding,
	RivetDurableTopicBusOptions,
	RivetDurableTopicContext,
	RivetDurableTopicOptions,
	RivetJobBinding,
	RivetJobClientOptions,
	RivetJobContext,
	RivetJobOptions,
	RivetJobTransport,
	RivetSchedulerBinding,
	RivetSchedulerClientOptions,
	RivetSchedulerContext,
	RivetSchedulerOptions,
	RivetSchedulerTransport,
} from "@hobo/runtime-rivet";
export {
	createRivetDurableObjectKvPort,
	type RivetDurableObjectKvOptions,
} from "./rivet-durable-object-kv.js";
export {
	rivetExternalEnvironmentKey,
	verifyRivetExternalEnvironment,
} from "./rivet-external-environment.js";
export {
	createRivetExternalPoolMappers,
	type RivetExternalPoolOptions,
} from "./rivet-external-pool-mapper.js";
export {
	createRivetHttpJobApplication,
	isRivetHttpJobApplication,
	type RivetHttpJobApplication,
	type RivetHttpJobOptions,
	type RivetJobHttpEntrypoint,
} from "./rivet-http-job.js";
export {
	createRivetHttpJobMappers,
	type RivetHttpJobMapperOptions,
} from "./rivet-http-job-mapper.js";
export {
	createRivetHttpSchedulerApplication,
	isRivetHttpSchedulerApplication,
	type RivetHttpSchedulerApplication,
	type RivetHttpSchedulerOptions,
	type RivetSchedulerHttpEntrypoint,
} from "./rivet-http-scheduler.js";
export {
	createRivetHttpSchedulerMappers,
	type RivetHttpSchedulerMapperOptions,
} from "./rivet-http-scheduler-mapper.js";
export {
	bindRivetJobSource,
	createRivetJobMapper,
	type RivetJobSource,
	rivetJobResource,
} from "./rivet-job-mapper.js";
export {
	bindRivetSchedulerSource,
	createRivetSchedulerMapper,
	type RivetSchedulerSource,
	rivetSchedulerResource,
} from "./rivet-scheduler-mapper.js";
export {
	createRivetWebSocketBindleMapper,
	type RivetWebSocketMapperOptions,
} from "./rivet-websocket-bindle-mapper.js";
export {
	bindRivetWebSocketCallbacks,
	bindRivetWebSocketComponent,
	type RivetWebSocketComponentBindings,
} from "./rivet-websocket-component.js";
export {
	createRivetWebSocketDurableHandlers,
	type RivetWebSocketObservation,
} from "./rivet-websocket-durable-handlers.js";
export {
	createRivetWebSocketDurableObject,
	createRivetWebSocketKvDurableObject,
	type RivetWebSocketKvBinding,
} from "./rivet-websocket-durable-object.js";
export {
	type RivetWebSocketKvActivation,
	startRivetWebSocketKvActivation,
} from "./rivet-websocket-kv-activation.js";
export { createRivetWebSocketKvBindleMappers } from "./rivet-websocket-kv-bindle-mapper.js";
export type { RivetWebSocketOutboundOptions } from "./rivet-websocket-outbound.js";
export {
	bindRivetWebSocketSessions,
	createRivetWebSocketSessions,
} from "./rivet-websocket-sessions.js";
export {
	createRivetDurableQueueActor,
	createRivetDurableTopicActor,
	createRivetDurableTopicBusActor,
	createRivetJobActor,
	createRivetJobClient,
	createRivetSchedulerActor,
	createRivetSchedulerClient,
	isRivetDurableQueueBinding,
	isRivetDurableTopicBinding,
	isRivetDurableTopicBusBinding,
	isRivetJobBinding,
	isRivetSchedulerBinding,
	RIVET_DURABLE_TOPIC_BUS_CAPABILITIES,
	RIVET_DURABLE_TOPIC_BUS_LIMITS,
	RIVET_DURABLE_TOPIC_LOG_CAPABILITIES,
	RIVET_DURABLE_TOPIC_LOG_LIMITS,
};

export type RivetDurableTopicSource =
	RivetStandaloneSource<RivetDurableTopicBinding>;
export type RivetDurableTopicBusSource =
	RivetStandaloneSource<RivetDurableTopicBusBinding>;

export function bindRivetDurableTopicSource(
	input: RivetDurableTopicSource,
): RivetDurableTopicSource {
	const source = bindRivetStandaloneSource(
		input,
		isRivetDurableTopicBinding,
		"topic",
	);
	if (source.binding.semanticDigest !== source.sourceFence.environmentDigest)
		throw new AlchemyIacError(
			"RIVET_SOURCE_MISMATCH",
			"the topic actor does not match the host-attested environment",
		);
	return source;
}

export function rivetDurableTopicResource(input: RivetDurableTopicSource) {
	const source = bindRivetDurableTopicSource(input);
	return rivetStandaloneResource(
		source,
		(binding) =>
			isRivetDurableTopicBinding(binding) &&
			binding.semanticDigest === source.sourceFence.environmentDigest,
		"topic",
		"rivet-async-topic",
	);
}

export function bindRivetDurableTopicBusSource(
	input: RivetDurableTopicBusSource,
): RivetDurableTopicBusSource {
	const source = bindRivetStandaloneSource(
		input,
		isRivetDurableTopicBusBinding,
		"topic bus",
	);
	if (source.binding.semanticDigest !== source.sourceFence.environmentDigest)
		throw new AlchemyIacError(
			"RIVET_SOURCE_MISMATCH",
			"the topic bus actor does not match the host-attested environment",
		);
	return source;
}

export function rivetDurableTopicBusResource(
	input: RivetDurableTopicBusSource,
) {
	const source = bindRivetDurableTopicBusSource(input);
	return rivetStandaloneResource(
		source,
		(binding) =>
			isRivetDurableTopicBusBinding(binding) &&
			binding.semanticDigest === source.sourceFence.environmentDigest,
		"topic bus",
		"rivet-async-topic-bus",
	);
}

export type RivetDurableQueueSource =
	RivetStandaloneSource<RivetDurableQueueBinding>;

export function bindRivetDurableQueueSource(
	input: RivetDurableQueueSource,
): RivetDurableQueueSource {
	const source = bindRivetStandaloneSource(
		input,
		isRivetDurableQueueBinding,
		"queue",
	);
	if (source.binding.semanticDigest !== source.sourceFence.environmentDigest)
		throw new AlchemyIacError(
			"RIVET_SOURCE_MISMATCH",
			"the queue actor does not match the host-attested environment",
		);
	return source;
}

export function rivetDurableQueueResource(input: RivetDurableQueueSource) {
	const source = bindRivetDurableQueueSource(input);
	return rivetStandaloneResource(
		source,
		(binding) =>
			isRivetDurableQueueBinding(binding) &&
			binding.semanticDigest === source.sourceFence.environmentDigest,
		"queue",
		"rivet-wit-queue",
	);
}

export function createRivetDurableQueueMapper<Entrypoint, Requirements>(
	input: RivetDurableQueueSource,
): AlchemyPrimitiveMapper<Entrypoint, Requirements, Providers> {
	const source = bindRivetDurableQueueSource(input);
	const validate = (value: AlchemyPrimitiveInput<Entrypoint, Requirements>) => {
		if (
			value.bindleName !== source.bindleName ||
			value.declaration.kind !== "queue" ||
			value.declaration.name !== source.resourceName ||
			value.declaration.dependsOn.length !== 0 ||
			value.declaration.annotations.length !== 0 ||
			!matchesQueueAllow(
				value.declaration.declaredAllow,
				source.binding.allow,
			) ||
			Object.keys(value.dependencyDeclarations).length !== 0
		)
			throw new AlchemyIacError(
				"PRIMITIVE_UNSUPPORTED",
				"the queue declaration does not match its verified Rivet source",
			);
		bindRivetDurableQueueSource(source);
	};
	const mapper: AlchemyPrimitiveMapper<Entrypoint, Requirements, Providers> = {
		resourceTypes: Object.freeze(["Rivet.DurableObject"]),
		operations: source.binding.allow,
		annotations: Object.freeze([]),
		bindsEntrypoint: false,
		limitations: Object.freeze([
			"The dedicated queue actor requires host-owned ingress, storage, physical fencing and stable semantics.",
			"This mapper provisions the standalone queue; binding a consuming application requires a compatible application mapper.",
			"A supplied pricing model must cover queue storage and requests; individual queue calls do not perform budget admission.",
		]),
		validate,
		build: (value) => {
			validate(value);
			if (Object.keys(value.dependencies).length !== 0)
				throw new AlchemyIacError(
					"BINDLE_GRAPH_UNSUPPORTED",
					"the standalone queue cannot bind dependencies",
				);
			return rivetDurableQueueResource(source).pipe(
				Effect.map((primary) => ({
					primary,
					resources: [primary],
					boundDependencies: [],
				})),
			);
		},
	};
	return Object.freeze(mapper);
}

function matchesQueueAllow(
	declared: readonly string[],
	allowed: readonly string[],
): boolean {
	if (
		!Array.isArray(declared) ||
		types.isProxy(declared) ||
		Object.getPrototypeOf(declared) !== Array.prototype ||
		declared.length !== allowed.length ||
		declared.length > 2 ||
		Reflect.ownKeys(declared).length !== declared.length + 1
	)
		return false;
	for (let index = 0; index < declared.length; index++) {
		const field = Object.getOwnPropertyDescriptor(declared, String(index));
		if (
			field?.enumerable !== true ||
			!Object.hasOwn(field, "value") ||
			!includesBounded(allowed, field.value)
		)
			return false;
	}
	return (
		everyBounded(declared, (operation) =>
			includesBounded(allowed, operation),
		) &&
		everyBounded(allowed, (operation) => includesBounded(declared, operation))
	);
}

export {
	bindRivetBindleBucketEntrypoint,
	createRivetBindleBucketApplication,
	type RivetBindleBucketApplication,
	type RivetBindleBucketApplicationOptions,
} from "./rivet-bindle-bucket.js";
export {
	createRivetBindleBucketMappers,
	type RivetBindleBucketMapperOptions,
} from "./rivet-bindle-bucket-mapper.js";
export {
	bindRivetBindleKvEntrypoint,
	createRivetBindleKvApplication,
	type RivetBindleKvApplication,
	type RivetBindleKvApplicationOptions,
} from "./rivet-bindle-kv.js";
export {
	createRivetBindleKvMappers,
	type RivetBindleKvMapperOptions,
} from "./rivet-bindle-kv-mapper.js";
export {
	createRivetBucketRecordBinding,
	isRivetBucketRecordBinding,
	type RivetBucketRecordBinding,
	type RivetBucketRecordOptions,
} from "./rivet-bucket-record.js";
export {
	bindRivetDocumentSource,
	createRivetDocumentMapper,
	type RivetDocumentSource,
	rivetDocumentResource,
} from "./rivet-document-mapper.js";
export type {
	RivetDocumentHttpEntrypoint,
	RivetDocumentRecordBinding,
	RivetDocumentRecordOptions,
	RivetHttpDocumentApplication,
	RivetHttpDocumentOptions,
} from "./rivet-http-document.js";
export {
	createRivetDocumentRecordBinding,
	createRivetHttpDocumentApplication,
	isRivetDocumentRecordBinding,
	isRivetHttpDocumentApplication,
} from "./rivet-http-document.js";
export type { RivetHttpDocumentMapperOptions } from "./rivet-http-document-mapper.js";
export { createRivetHttpDocumentMappers } from "./rivet-http-document-mapper.js";
export {
	createRivetHttpWitQueueApplication,
	isRivetHttpWitQueueApplication,
	type RivetHttpWitQueueApplication,
	type RivetHttpWitQueueOptions,
	type RivetQueueHttpEntrypoint,
} from "./rivet-http-wit-queue.js";
export {
	createRivetHttpWitQueueMappers,
	type RivetHttpWitQueueMapperOptions,
} from "./rivet-http-wit-queue-mapper.js";
export {
	createRivetKvRecordBinding,
	isRivetKvRecordBinding,
	type RivetKvRecordBinding,
	type RivetKvRecordOptions,
} from "./rivet-kv-record.js";
