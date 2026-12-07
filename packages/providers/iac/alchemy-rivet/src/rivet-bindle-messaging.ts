/* oxlint-disable anti-slop/no-object-parameters, anti-slop/no-runtime-typeof */
import { types } from "node:util";
import { compileBindleDocumentGrants } from "@hobo/data-core";
import { AlchemyIacError } from "@hobo/iac-alchemy";
import { compileBindleBucketGrants } from "@hobo/runtime-core/bindle-bucket-grants";
import { compileBindleKvGrants } from "@hobo/runtime-core/bindle-kv-grants";
import {
	type BindleRemoteQueueClaim,
	compileBindleQueueGrants,
	createBindleRemoteQueueWitHost,
} from "@hobo/runtime-core/bindle-queue-host";
import { compileBindleTopicGrants } from "@hobo/runtime-core/durable-messaging-host";
import type { DurableQueueWitHost } from "@hobo/runtime-core/durable-queue-host";
import {
	isRivetDurableQueueBinding,
	isRivetDurableTopicBusBinding,
	type RivetDurableQueueBinding,
} from "@hobo/runtime-rivet";
import {
	appendBounded,
	everyBounded,
	findBounded,
	includesBounded,
	mapBounded,
	someBounded,
} from "./rivet-bounded-array.js";
import {
	isRivetBucketRecordBinding,
	type RivetBucketRecordBinding,
} from "./rivet-bucket-record.js";
import {
	isRivetDocumentRecordBinding,
	type RivetDocumentRecordBinding,
} from "./rivet-http-document.js";
import {
	createRivetBindleTopicBusApplication,
	isRivetHttpTopicBusApplication,
	type RivetBindleTopicBusApplicationOptions,
	type RivetHttpTopicBusApplication,
} from "./rivet-http-topic-bus.js";
import {
	isRivetKvRecordBinding,
	type RivetKvRecordBinding,
} from "./rivet-kv-record.js";

export interface RivetBindleQueueTransport {
	readonly resourceName: string;
	readonly queue: RivetDurableQueueBinding;
	readonly transport: DurableQueueWitHost;
	readonly maxInFlight: number;
	readonly timeoutMs: number;
}
export interface RivetBindleMessagingOptions
	extends Omit<RivetBindleTopicBusApplicationOptions, "application"> {
	readonly queues: readonly RivetBindleQueueTransport[];
	readonly documents?: readonly RivetDocumentRecordBinding[];
	readonly kv?: readonly RivetKvRecordBinding[];
	readonly buckets?: readonly RivetBucketRecordBinding[];
	readonly now: () => number;
	readonly verifyQueue: (
		claim: BindleRemoteQueueClaim & {
			readonly queue: RivetDurableQueueBinding;
		},
	) => boolean | Promise<boolean>;
	readonly application: (
		topics: Parameters<RivetBindleTopicBusApplicationOptions["application"]>[0],
		queues: ReturnType<typeof createBindleRemoteQueueWitHost>,
		documents: RivetBindleDocumentHost,
		kv: RivetBindleKvHost,
		buckets: RivetBindleBucketHost,
	) => (request: Request) => Response | Promise<Response>;
}

export interface RivetBindleDocumentHost {
	readonly document: (
		resourceName: string,
	) => RivetDocumentRecordBinding["records"];
}
export interface RivetBindleKvHost {
	readonly store: (resourceName: string) => RivetKvRecordBinding["store"];
	readonly wit: (resourceName: string) => RivetKvRecordBinding["wit"];
}
export interface RivetBindleBucketHost {
	readonly bucket: (resourceName: string) => RivetBucketRecordBinding["store"];
	readonly wit: (resourceName: string) => RivetBucketRecordBinding["wit"];
}
export interface RivetBindleMessagingApplication {
	readonly application: RivetHttpTopicBusApplication;
	readonly queues: ReturnType<typeof createBindleRemoteQueueWitHost>;
	readonly documents: RivetBindleDocumentHost;
	readonly kv: RivetBindleKvHost;
	readonly buckets: RivetBindleBucketHost;
}
export interface RivetBindleMessagingCapture {
	readonly bindleName: string;
	readonly applicationName: string;
	readonly topics: ReturnType<typeof compileBindleTopicGrants>;
	readonly documents: readonly RivetDocumentRecordBinding[];
	readonly kv: readonly RivetKvRecordBinding[];
	readonly buckets: readonly RivetBucketRecordBinding[];
	readonly queues: readonly {
		readonly resourceName: string;
		readonly queue: RivetDurableQueueBinding;
	}[];
}
const applications = new WeakMap<
	RivetBindleMessagingApplication,
	RivetBindleMessagingCapture
>();
export function inspectRivetBindleMessagingApplication(
	input: RivetBindleMessagingApplication,
): RivetBindleMessagingCapture | undefined {
	try {
		const captured = applications.get(input);
		if (
			!captured ||
			!isRivetHttpTopicBusApplication(input.application) ||
			!everyBounded(captured.documents, isRivetDocumentRecordBinding) ||
			!everyBounded(captured.kv, isRivetKvRecordBinding) ||
			!everyBounded(captured.buckets, isRivetBucketRecordBinding) ||
			!everyBounded(captured.queues, (entry) =>
				isRivetDurableQueueBinding(entry.queue),
			)
		)
			return undefined;
		return captured;
	} catch {
		return undefined;
	}
}

function invalid(): never {
	throw new AlchemyIacError(
		"RIVET_SOURCE_INVALID",
		"the Bindle resource bindings do not match the application",
	);
}

function ownRecord(
	value: object,
	required: readonly string[],
	optional: readonly string[] = [],
): void {
	if (
		types.isProxy(value) ||
		Array.isArray(value) ||
		(Object.getPrototypeOf(value) !== Object.prototype &&
			Object.getPrototypeOf(value) !== null)
	)
		invalid();
	const keys = Reflect.ownKeys(value);
	if (
		someBounded(
			keys,
			(key) =>
				typeof key !== "string" ||
				(!includesBounded(required, key) && !includesBounded(optional, key)),
		) ||
		someBounded(required, (key) => !includesBounded(keys, key))
	)
		invalid();
	for (let i = 0; i < keys.length; i++) {
		const key = keys[i];
		if (key === undefined) invalid();
		const descriptor = Object.getOwnPropertyDescriptor(value, key);
		if (descriptor?.enumerable !== true || !Object.hasOwn(descriptor, "value"))
			invalid();
	}
}

export function createRivetBindleMessagingApplication(
	options: RivetBindleMessagingOptions,
): RivetBindleMessagingApplication {
	if (typeof options !== "object" || options === null || types.isProxy(options))
		return invalid();
	ownRecord(
		options,
		[
			"actorName",
			"bus",
			"clientOptions",
			"verifyScope",
			"authorize",
			"bindle",
			"operations",
			"hostOptions",
			"application",
			"queues",
			"now",
			"verifyQueue",
		],
		["authorizationTimeoutMs", "documents", "kv", "buckets"],
	);
	if (
		!Array.isArray(options.queues) ||
		types.isProxy(options.queues) ||
		options.queues.length > 256 ||
		typeof options.verifyQueue !== "function" ||
		types.isProxy(options.verifyQueue) ||
		typeof options.application !== "function" ||
		types.isProxy(options.application)
	)
		return invalid();
	if (
		Object.getPrototypeOf(options.queues) !== Array.prototype ||
		Reflect.ownKeys(options.queues).length !== options.queues.length + 1
	)
		return invalid();
	for (let i = 0; i < options.queues.length; i++) {
		const descriptor = Object.getOwnPropertyDescriptor(
			options.queues,
			String(i),
		);
		if (descriptor?.enumerable !== true || !Object.hasOwn(descriptor, "value"))
			return invalid();
	}
	const {
		queues,
		documents = [],
		kv = [],
		buckets = [],
		now,
		verifyQueue,
		application,
		...topicOptions
	} = options;
	if (
		!Array.isArray(documents) ||
		types.isProxy(documents) ||
		Object.getPrototypeOf(documents) !== Array.prototype ||
		documents.length > 256 ||
		Reflect.ownKeys(documents).length !== documents.length + 1
	)
		return invalid();
	for (let i = 0; i < documents.length; i++) {
		const field = Object.getOwnPropertyDescriptor(documents, String(i));
		if (field?.enumerable !== true || !Object.hasOwn(field, "value"))
			return invalid();
	}
	if (
		!Array.isArray(kv) ||
		types.isProxy(kv) ||
		Object.getPrototypeOf(kv) !== Array.prototype ||
		kv.length > 256 ||
		Reflect.ownKeys(kv).length !== kv.length + 1
	)
		return invalid();
	for (let i = 0; i < kv.length; i++) {
		const field = Object.getOwnPropertyDescriptor(kv, String(i));
		if (field?.enumerable !== true || !Object.hasOwn(field, "value"))
			return invalid();
	}
	if (
		!Array.isArray(buckets) ||
		types.isProxy(buckets) ||
		Object.getPrototypeOf(buckets) !== Array.prototype ||
		buckets.length > 256 ||
		Reflect.ownKeys(buckets).length !== buckets.length + 1
	)
		return invalid();
	for (let i = 0; i < buckets.length; i++) {
		const field = Object.getOwnPropertyDescriptor(buckets, String(i));
		if (field?.enumerable !== true || !Object.hasOwn(field, "value"))
			return invalid();
	}
	if (!isRivetDurableTopicBusBinding(topicOptions.bus)) return invalid();
	if (
		typeof topicOptions.bindle !== "object" ||
		topicOptions.bindle === null ||
		types.isProxy(topicOptions.bindle)
	)
		return invalid();
	ownRecord(topicOptions.bindle, [
		"bindleName",
		"applicationName",
		"resources",
		"edges",
		"bindings",
	]);
	const grants = compileBindleQueueGrants(topicOptions.bindle);
	const topicGrants = compileBindleTopicGrants({
		applicationName: topicOptions.bindle.applicationName,
		resources: topicOptions.bindle.resources,
		edges: topicOptions.bindle.edges,
		bindings: topicOptions.bindle.bindings,
	});
	if (grants.length !== queues.length) return invalid();
	const documentGrants = compileBindleDocumentGrants(topicOptions.bindle);
	if (documentGrants.length !== documents.length) return invalid();
	const kvGrants = compileBindleKvGrants(topicOptions.bindle);
	if (kvGrants.length !== kv.length) return invalid();
	const bucketGrants = compileBindleBucketGrants(topicOptions.bindle);
	if (bucketGrants.length !== buckets.length) return invalid();

	const actors = [topicOptions.actorName, topicOptions.bus.actorName];
	const captured = mapBounded(queues, (item) => {
		if (typeof item !== "object" || item === null || types.isProxy(item))
			return invalid();
		ownRecord(item, [
			"resourceName",
			"queue",
			"transport",
			"maxInFlight",
			"timeoutMs",
		]);
		if (
			!isRivetDurableQueueBinding(item.queue) ||
			includesBounded(actors, item.queue.actorName)
		)
			return invalid();
		const grant = findBounded(
			grants,
			(entry) => entry.resourceName === item.resourceName,
		);
		if (
			!grant ||
			grant.allow.length !== item.queue.allow.length ||
			!everyBounded(grant.allow, (verb) =>
				includesBounded(item.queue.allow, verb),
			)
		)
			return invalid();
		appendBounded(actors, item.queue.actorName);
		return Object.freeze({
			resourceName: item.resourceName,
			queue: item.queue,
			port: item.transport,
			limits: item.queue.limits,
			maxInFlight: item.maxInFlight,
			timeoutMs: item.timeoutMs,
		});
	});
	const capturedDocuments = mapBounded(documents, (document) => {
		if (
			!isRivetDocumentRecordBinding(document) ||
			document.actorName !== topicOptions.actorName ||
			document.bindleName !== topicOptions.bindle.bindleName ||
			includesBounded(actors, document.document.actorName)
		)
			return invalid();
		const grant = findBounded(
			documentGrants,
			(item) => item.resourceName === document.grant.resourceName,
		);
		if (
			!grant ||
			grant.allow.length !== document.grant.allow.length ||
			!everyBounded(grant.allow, (verb) =>
				includesBounded(document.grant.allow, verb),
			)
		)
			return invalid();
		appendBounded(actors, document.document.actorName);
		return document;
	});
	const kvNames: string[] = [];
	const capturedKv = mapBounded(kv, (binding) => {
		if (
			!isRivetKvRecordBinding(binding) ||
			binding.actorName !== topicOptions.actorName ||
			binding.bindleName !== topicOptions.bindle.bindleName ||
			includesBounded(actors, binding.storage.actorName)
		)
			return invalid();
		const grant = findBounded(
			kvGrants,
			(item) => item.resourceName === binding.grant.resourceName,
		);
		if (
			!grant ||
			includesBounded(kvNames, binding.grant.resourceName) ||
			grant.allow.length !== binding.grant.allow.length ||
			!everyBounded(grant.allow, (verb) =>
				includesBounded(binding.grant.allow, verb),
			)
		)
			return invalid();
		appendBounded(kvNames, binding.grant.resourceName);
		appendBounded(actors, binding.storage.actorName);
		return binding;
	});
	const bucketNames: string[] = [];
	const capturedBuckets = mapBounded(buckets, (binding) => {
		if (
			!isRivetBucketRecordBinding(binding) ||
			binding.actorName !== topicOptions.actorName ||
			binding.bindleName !== topicOptions.bindle.bindleName ||
			includesBounded(actors, binding.storage.actorName)
		)
			return invalid();
		const grant = findBounded(
			bucketGrants,
			(item) => item.resourceName === binding.grant.resourceName,
		);
		if (
			!grant ||
			includesBounded(bucketNames, binding.grant.resourceName) ||
			grant.allow.length !== binding.grant.allow.length ||
			!everyBounded(grant.allow, (verb) =>
				includesBounded(binding.grant.allow, verb),
			)
		)
			return invalid();
		appendBounded(bucketNames, binding.grant.resourceName);
		appendBounded(actors, binding.storage.actorName);
		return binding;
	});
	const documentHost: RivetBindleDocumentHost = Object.freeze({
		document(resourceName: string) {
			const binding = findBounded(
				capturedDocuments,
				(item) => item.grant.resourceName === resourceName,
			);
			if (!binding || !isRivetDocumentRecordBinding(binding)) return invalid();
			return binding.records;
		},
	});
	const kvHost: RivetBindleKvHost = Object.freeze({
		store(resourceName: string) {
			const binding = findBounded(
				capturedKv,
				(item) => item.grant.resourceName === resourceName,
			);
			if (!binding || !isRivetKvRecordBinding(binding)) return invalid();
			return binding.store;
		},
		wit(resourceName: string) {
			const binding = findBounded(
				capturedKv,
				(item) => item.grant.resourceName === resourceName,
			);
			if (!binding || !isRivetKvRecordBinding(binding)) return invalid();
			return binding.wit;
		},
	});
	const bucketHost: RivetBindleBucketHost = Object.freeze({
		bucket(resourceName: string) {
			const binding = findBounded(
				capturedBuckets,
				(item) => item.grant.resourceName === resourceName,
			);
			if (!binding || !isRivetBucketRecordBinding(binding)) return invalid();
			return binding.store;
		},
		wit(resourceName: string) {
			const binding = findBounded(
				capturedBuckets,
				(item) => item.grant.resourceName === resourceName,
			);
			if (!binding || !isRivetBucketRecordBinding(binding)) return invalid();
			return binding.wit;
		},
	});
	const host = createBindleRemoteQueueWitHost(topicOptions.bindle, captured, {
		now,
		async verify(claim) {
			const binding = findBounded(
				captured,
				(item) => item.resourceName === claim.grant.resourceName,
			);
			if (
				!binding ||
				binding.port !== claim.port ||
				!isRivetDurableQueueBinding(binding.queue)
			)
				return false;
			try {
				return (
					(await verifyQueue(
						Object.freeze({ ...claim, queue: binding.queue }),
					)) === true && isRivetDurableQueueBinding(binding.queue)
				);
			} catch {
				return false;
			}
		},
	});
	const bound = createRivetBindleTopicBusApplication({
		...topicOptions,
		application: (topics) =>
			application(topics, host, documentHost, kvHost, bucketHost),
	});
	const result = Object.freeze({
		application: bound,
		queues: host,
		documents: documentHost,
		kv: kvHost,
		buckets: bucketHost,
	});
	applications.set(
		result,
		Object.freeze({
			bindleName: topicOptions.bindle.bindleName,
			applicationName: topicOptions.bindle.applicationName,
			topics: topicGrants,
			documents: Object.freeze(capturedDocuments),
			kv: Object.freeze(capturedKv),
			buckets: Object.freeze(capturedBuckets),
			queues: Object.freeze(
				mapBounded(captured, ({ resourceName, queue }) =>
					Object.freeze({ resourceName, queue }),
				),
			),
		}),
	);
	return result;
}
/* oxlint-enable anti-slop/no-object-parameters, anti-slop/no-runtime-typeof */
