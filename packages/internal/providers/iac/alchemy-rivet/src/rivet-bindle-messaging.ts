/* oxlint-disable anti-slop/no-object-parameters, anti-slop/no-runtime-typeof, anti-slop/no-unknown-returns, anti-slop/no-reflect-apply */
import { types } from "node:util";
import { compileBindleDocumentGrants } from "@hobo/data-core";
import type { BindleForAlchemy } from "@hobo/iac-alchemy/bindle-contract";
import { AlchemyIacError } from "@hobo/iac-alchemy/errors";
import { compileBindleBucketGrants } from "@hobo/runtime-core/bindle-bucket-grants";
import {
	type BindleExternalClaim,
	createBindleExternalScope,
} from "@hobo/runtime-core/bindle-external-host";
import { compileBindleJobGrants } from "@hobo/runtime-core/bindle-job-grants";
import {
	type BindleJobClaim,
	createBindleJobWitHost,
} from "@hobo/runtime-core/bindle-job-host";
import { compileBindleKvGrants } from "@hobo/runtime-core/bindle-kv-grants";
import {
	type BindleRemoteQueueClaim,
	compileBindleQueueGrants,
	createBindleRemoteQueueWitHost,
} from "@hobo/runtime-core/bindle-queue-host";
import { compileBindleScheduleGrants } from "@hobo/runtime-core/bindle-schedule-grants";
import {
	type BindleSchedulerClaim,
	createBindleSchedulerWitHost,
} from "@hobo/runtime-core/bindle-scheduler-host";
import { compileBindleTopicGrants } from "@hobo/runtime-core/durable-messaging-host";
import type { DurableQueueWitHost } from "@hobo/runtime-core/durable-queue-host";
import {
	createRivetJobClient,
	createRivetSchedulerClient,
	isRivetDurableQueueBinding,
	isRivetDurableTopicBusBinding,
	isRivetJobBinding,
	isRivetSchedulerBinding,
	type RivetDurableQueueBinding,
	type RivetJobBinding,
	type RivetJobTransport,
	type RivetSchedulerBinding,
	type RivetSchedulerTransport,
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
	isRivetAsyncResult,
	isRivetSynchronousTrue,
} from "./rivet-composition-support.js";
import {
	isRivetDocumentRecordBinding,
	type RivetDocumentRecordBinding,
} from "./rivet-http-document.js";
import {
	isRivetKvRecordBinding,
	type RivetKvRecordBinding,
} from "./rivet-kv-record.js";
import {
	createRivetHttpActor,
	isRivetHttpBinding,
	type RivetHttpBinding,
	type RivetHttpEntrypoint,
	type RivetHttpRequestObservation,
} from "./rivet-runtime.js";
import {
	createRivetBindleTopicBusApplication,
	isRivetHttpTopicBusApplication,
	type RivetBindleTopicBusApplicationOptions,
	type RivetHttpHandlerEntrypoint,
	type RivetHttpTopicBusApplication,
} from "./rivet-topic-application.js";

export interface RivetBindleQueueTransport {
	readonly resourceName: string;
	readonly queue: RivetDurableQueueBinding;
	readonly transport: DurableQueueWitHost;
	readonly maxInFlight: number;
	readonly timeoutMs: number;
}
export interface RivetBindleJobTransport {
	readonly resourceName: string;
	readonly job: RivetJobBinding;
	readonly transport: RivetJobTransport;
	readonly maxInFlight: number;
	readonly timeoutMs: number;
}
export interface RivetBindleSchedulerTransport {
	readonly resourceName: string;
	readonly scheduler: RivetSchedulerBinding;
	readonly transport: RivetSchedulerTransport;
	readonly maxInFlight: number;
	readonly timeoutMs: number;
}
export interface RivetBindleMessagingOptions
	extends Omit<RivetBindleTopicBusApplicationOptions, "application"> {
	readonly queues: readonly RivetBindleQueueTransport[];
	readonly jobs?: readonly RivetBindleJobTransport[];
	readonly schedules?: readonly RivetBindleSchedulerTransport[];
	readonly verifySchedule?: (
		claim: BindleSchedulerClaim & {
			readonly scheduler: RivetSchedulerBinding;
			readonly transport: RivetSchedulerTransport;
		},
	) => boolean;
	readonly verifyJob?: (
		claim: BindleJobClaim & {
			readonly job: RivetJobBinding;
			readonly transport: RivetJobTransport;
		},
	) => boolean;
	readonly verifyExternal?: (claim: BindleExternalClaim) => boolean;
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
		jobs: ReturnType<typeof createBindleJobWitHost>,
		schedules: ReturnType<typeof createBindleSchedulerWitHost>,
		externals: ReturnType<typeof createBindleExternalScope>["access"],
	) => (request: Request) => Response | Promise<Response>;
}

export interface RivetTopiclessMessagingOptions
	extends Omit<
		RivetBindleMessagingOptions,
		| "bus"
		| "clientOptions"
		| "operations"
		| "hostOptions"
		| "verifyScope"
		| "authorize"
		| "application"
	> {
	readonly mode: "topicless";
	readonly environmentDigest: string;
	readonly verifyScope: (
		claim: Readonly<{ actorName: string; environmentDigest: string }>,
	) => boolean;
	readonly authorize: (
		claim: RivetHttpRequestObservation,
	) => boolean | Promise<boolean>;
	readonly application: (
		queues: ReturnType<typeof createBindleRemoteQueueWitHost>,
		documents: RivetBindleDocumentHost,
		kv: RivetBindleKvHost,
		buckets: RivetBindleBucketHost,
		jobs: ReturnType<typeof createBindleJobWitHost>,
		schedules: ReturnType<typeof createBindleSchedulerWitHost>,
		externals: ReturnType<typeof createBindleExternalScope>["access"],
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
export interface RivetTopiclessHttpApplication {
	readonly http: RivetHttpBinding<RivetHttpHandlerEntrypoint>;
}
export interface RivetBindleMessagingApplication<
	A = RivetHttpTopicBusApplication,
> {
	readonly application: A;
	readonly queues: ReturnType<typeof createBindleRemoteQueueWitHost>;
	readonly documents: RivetBindleDocumentHost;
	readonly kv: RivetBindleKvHost;
	readonly buckets: RivetBindleBucketHost;
	readonly jobs: ReturnType<typeof createBindleJobWitHost>;
	readonly schedules: ReturnType<typeof createBindleSchedulerWitHost>;
	readonly externals: ReturnType<typeof createBindleExternalScope>;
}
export interface RivetBindleMessagingCapture {
	readonly bindleName: string;
	readonly applicationName: string;
	readonly environmentDigest?: string;
	readonly topics: ReturnType<typeof compileBindleTopicGrants>;
	readonly externals: readonly BindleExternalClaim[];
	readonly documents: readonly RivetDocumentRecordBinding[];
	readonly kv: readonly RivetKvRecordBinding[];
	readonly buckets: readonly RivetBucketRecordBinding[];
	readonly jobs: readonly {
		readonly resourceName: string;
		readonly job: RivetJobBinding;
	}[];
	readonly schedules: readonly {
		readonly resourceName: string;
		readonly scheduler: RivetSchedulerBinding;
	}[];
	readonly queues: readonly {
		readonly resourceName: string;
		readonly queue: RivetDurableQueueBinding;
	}[];
}
const applications = new WeakMap<
	RivetBindleMessagingApplication<
		RivetHttpTopicBusApplication | RivetTopiclessHttpApplication
	>,
	RivetBindleMessagingCapture
>();
const topiclessApplications = new WeakMap<
	RivetTopiclessHttpApplication,
	() => boolean
>();
export function inspectRivetBindleMessagingApplication(
	input: RivetBindleMessagingApplication<
		RivetHttpTopicBusApplication | RivetTopiclessHttpApplication
	>,
): RivetBindleMessagingCapture | undefined {
	try {
		const captured = applications.get(input);
		if (
			!captured ||
			!(
				isRivetHttpTopicBusApplication(input.application) ||
				(topiclessApplications.get(input.application) !== undefined &&
					isRivetHttpBinding(input.application.http) &&
					topiclessApplications.get(input.application)?.() === true)
			) ||
			!everyBounded(captured.documents, isRivetDocumentRecordBinding) ||
			!everyBounded(captured.kv, isRivetKvRecordBinding) ||
			!everyBounded(captured.buckets, isRivetBucketRecordBinding) ||
			input.externals.claims !== captured.externals ||
			!input.externals.available() ||
			!everyBounded(captured.jobs, (entry) => isRivetJobBinding(entry.job)) ||
			!everyBounded(captured.schedules, (entry) =>
				isRivetSchedulerBinding(entry.scheduler),
			) ||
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

export function bindRivetBindleMessagingEntrypoint<Requirements>(
	bindle: BindleForAlchemy<RivetHttpEntrypoint, Requirements>,
	application: RivetBindleMessagingApplication<
		RivetHttpTopicBusApplication | RivetTopiclessHttpApplication
	>,
): BindleForAlchemy<RivetHttpEntrypoint, Requirements> {
	const captured = inspectRivetBindleMessagingApplication(application);
	if (
		!captured ||
		typeof bindle !== "object" ||
		bindle === null ||
		types.isProxy(bindle)
	)
		return invalid();
	const property = (key: string, required = true): unknown => {
		const descriptor = Object.getOwnPropertyDescriptor(bindle, key);
		if (descriptor === undefined && !required) return undefined;
		if (!descriptor || !Object.hasOwn(descriptor, "value")) return invalid();
		return descriptor.value;
	};
	const name = property("name");
	const resources = property("resources");
	const edges = property("edges");
	const requirements = property("requirements");
	const connectors = property("connectors", false);
	const entrypoint = property("entrypoint");
	if (
		name !== captured.bindleName ||
		typeof entrypoint !== "function" ||
		types.isProxy(entrypoint)
	)
		return invalid();
	const previous: unknown = Reflect.apply(entrypoint, bindle, [
		captured.applicationName,
	]);
	if (
		isRivetAsyncResult(previous) ||
		(previous !== undefined &&
			previous !== application.application.http.entrypoint)
	)
		return invalid();
	const result = {
		name,
		resources,
		edges,
		requirements,
		entrypoint: (resourceName: string) =>
			resourceName === captured.applicationName
				? application.application.http.entrypoint
				: Reflect.apply(entrypoint, bindle, [resourceName]),
	};
	if (connectors !== undefined)
		Object.defineProperty(result, "connectors", {
			value: connectors,
			enumerable: true,
		});
	if (inspectRivetBindleMessagingApplication(application) !== captured)
		return invalid();
	return Object.freeze(result) as BindleForAlchemy<
		RivetHttpEntrypoint,
		Requirements
	>;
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
	options: RivetTopiclessMessagingOptions,
): RivetBindleMessagingApplication<RivetTopiclessHttpApplication>;
export function createRivetBindleMessagingApplication(
	options: RivetBindleMessagingOptions,
): RivetBindleMessagingApplication;
export function createRivetBindleMessagingApplication(
	input: RivetBindleMessagingOptions | RivetTopiclessMessagingOptions,
): RivetBindleMessagingApplication<
	RivetHttpTopicBusApplication | RivetTopiclessHttpApplication
> {
	if (typeof input !== "object" || input === null || types.isProxy(input))
		return invalid();
	const options = input as RivetBindleMessagingOptions &
		Partial<RivetTopiclessMessagingOptions>;
	const mode = Object.getOwnPropertyDescriptor(input, "mode");
	const topicless =
		mode !== undefined &&
		Object.hasOwn(mode, "value") &&
		mode.value === "topicless";
	ownRecord(
		options,
		[
			"actorName",
			...(topicless ? ["mode", "environmentDigest"] : ["bus", "clientOptions"]),
			"verifyScope",
			"authorize",
			"bindle",
			...(topicless ? [] : ["operations", "hostOptions"]),
			"application",
			"queues",
			"now",
			"verifyQueue",
		],
		[
			"authorizationTimeoutMs",
			"documents",
			"kv",
			"buckets",
			"jobs",
			"verifyJob",
			"schedules",
			"verifySchedule",
			"verifyExternal",
		],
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
		jobs = [],
		verifyJob,
		schedules = [],
		verifySchedule,
		verifyExternal,
		documents = [],
		kv = [],
		buckets = [],
		now,
		verifyQueue,
		application,
		...topicOptions
	} = options;
	const topiclessSnapshot =
		topicOptions as Partial<RivetTopiclessMessagingOptions>;
	const environmentDigest = topicless
		? topiclessSnapshot.environmentDigest
		: undefined;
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
	if (!topicless && !isRivetDurableTopicBusBinding(topicOptions.bus))
		return invalid();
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
	const bindleName = topicOptions.bindle.bindleName;
	const applicationName = topicOptions.bindle.applicationName;
	const externals = createBindleExternalScope(topicOptions.bindle, {
		verify: verifyExternal ?? (() => false),
	});
	if (
		externals.claims.length > 0 &&
		(typeof verifyExternal !== "function" || types.isProxy(verifyExternal))
	)
		return invalid();
	const scheduleGrants = compileBindleScheduleGrants(topicOptions.bindle);
	if (
		!Array.isArray(schedules) ||
		types.isProxy(schedules) ||
		Object.getPrototypeOf(schedules) !== Array.prototype ||
		schedules.length > 256 ||
		Reflect.ownKeys(schedules).length !== schedules.length + 1 ||
		scheduleGrants.length !== schedules.length ||
		(schedules.length > 0 &&
			(typeof verifySchedule !== "function" || types.isProxy(verifySchedule)))
	)
		return invalid();
	for (let i = 0; i < schedules.length; i++) {
		const field = Object.getOwnPropertyDescriptor(schedules, String(i));
		if (field?.enumerable !== true || !Object.hasOwn(field, "value"))
			return invalid();
	}
	const jobGrants = compileBindleJobGrants(topicOptions.bindle);
	if (
		!Array.isArray(jobs) ||
		types.isProxy(jobs) ||
		Object.getPrototypeOf(jobs) !== Array.prototype ||
		jobs.length > 256 ||
		Reflect.ownKeys(jobs).length !== jobs.length + 1 ||
		jobGrants.length !== jobs.length ||
		(jobs.length > 0 &&
			(typeof verifyJob !== "function" || types.isProxy(verifyJob)))
	)
		return invalid();
	for (let i = 0; i < jobs.length; i++) {
		const field = Object.getOwnPropertyDescriptor(jobs, String(i));
		if (field?.enumerable !== true || !Object.hasOwn(field, "value"))
			return invalid();
	}
	const grants = compileBindleQueueGrants(topicOptions.bindle);
	const topicGrants = compileBindleTopicGrants({
		applicationName,
		resources: topicOptions.bindle.resources,
		edges: topicOptions.bindle.edges,
		bindings: topicOptions.bindle.bindings,
	});
	if (
		topicless &&
		(topicGrants.length !== 0 ||
			typeof environmentDigest !== "string" ||
			!/^sha256:[a-f0-9]{64}$/u.test(environmentDigest))
	)
		return invalid();
	if (grants.length !== queues.length) return invalid();
	const documentGrants = compileBindleDocumentGrants(topicOptions.bindle);
	if (documentGrants.length !== documents.length) return invalid();
	const kvGrants = compileBindleKvGrants(topicOptions.bindle);
	if (kvGrants.length !== kv.length) return invalid();
	const bucketGrants = compileBindleBucketGrants(topicOptions.bindle);
	if (bucketGrants.length !== buckets.length) return invalid();

	const actors = topicless
		? [topicOptions.actorName]
		: [topicOptions.actorName, topicOptions.bus.actorName];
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
	const capturedJobs = mapBounded(jobs, (item) => {
		if (typeof item !== "object" || item === null || types.isProxy(item))
			return invalid();
		ownRecord(item, [
			"resourceName",
			"job",
			"transport",
			"maxInFlight",
			"timeoutMs",
		]);
		if (
			!isRivetJobBinding(item.job) ||
			includesBounded(actors, item.job.actorName)
		)
			return invalid();
		const grant = findBounded(
			jobGrants,
			(entry) => entry.resourceName === item.resourceName,
		);
		if (!grant) return invalid();
		appendBounded(actors, item.job.actorName);
		const port = createRivetJobClient({
			binding: item.job,
			transport: item.transport,
			maxInFlight: item.maxInFlight,
			timeoutMs: item.timeoutMs,
			verify: () => true,
		});
		return Object.freeze({
			resourceName: item.resourceName,
			job: item.job,
			transport: item.transport,
			maxInFlight: item.maxInFlight,
			timeoutMs: item.timeoutMs,
			port,
		});
	});
	const jobsHost = createBindleJobWitHost(topicOptions.bindle, capturedJobs, {
		verify(claim) {
			const binding = findBounded(
				capturedJobs,
				(item) => item.resourceName === claim.grant.resourceName,
			);
			if (
				!binding ||
				binding.port !== claim.port ||
				!isRivetJobBinding(binding.job) ||
				typeof verifyJob !== "function"
			)
				return false;
			try {
				const decision = verifyJob(
					Object.freeze({
						...claim,
						job: binding.job,
						transport: binding.transport,
					}),
				);
				return decision === true ? isRivetJobBinding(binding.job) : decision;
			} catch {
				return false;
			}
		},
	});
	const capturedSchedules = mapBounded(schedules, (item) => {
		if (typeof item !== "object" || item === null || types.isProxy(item))
			return invalid();
		ownRecord(item, [
			"resourceName",
			"scheduler",
			"transport",
			"maxInFlight",
			"timeoutMs",
		]);
		if (
			!isRivetSchedulerBinding(item.scheduler) ||
			includesBounded(actors, item.scheduler.actorName)
		)
			return invalid();
		const grant = findBounded(
			scheduleGrants,
			(entry) => entry.resourceName === item.resourceName,
		);
		if (!grant) return invalid();
		appendBounded(actors, item.scheduler.actorName);
		const port = createRivetSchedulerClient({
			binding: item.scheduler,
			transport: item.transport,
			maxInFlight: item.maxInFlight,
			timeoutMs: item.timeoutMs,
			verify: () => true,
		});
		return Object.freeze({
			resourceName: item.resourceName,
			scheduler: item.scheduler,
			transport: item.transport,
			maxInFlight: item.maxInFlight,
			timeoutMs: item.timeoutMs,
			port,
		});
	});
	const schedulesHost = createBindleSchedulerWitHost(
		topicOptions.bindle,
		capturedSchedules,
		{
			verify(claim) {
				const binding = findBounded(
					capturedSchedules,
					(item) => item.resourceName === claim.grant.resourceName,
				);
				if (
					!binding ||
					binding.port !== claim.port ||
					!isRivetSchedulerBinding(binding.scheduler) ||
					typeof verifySchedule !== "function"
				)
					return false;
				try {
					const decision = verifySchedule(
						Object.freeze({
							...claim,
							scheduler: binding.scheduler,
							transport: binding.transport,
						}),
					);
					return decision === true
						? isRivetSchedulerBinding(binding.scheduler)
						: decision;
				} catch {
					return false;
				}
			},
		},
	);
	const capturedDocuments = mapBounded(documents, (document) => {
		if (
			!isRivetDocumentRecordBinding(document) ||
			document.actorName !== topicOptions.actorName ||
			document.bindleName !== bindleName ||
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
			binding.bindleName !== bindleName ||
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
			binding.bindleName !== bindleName ||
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
	let bound: RivetHttpTopicBusApplication | RivetTopiclessHttpApplication;
	if (topicless) {
		const verifyScope = topiclessSnapshot.verifyScope;
		const authorizeHttp = topiclessSnapshot.authorize;
		if (
			topicOptions.actorName !== applicationName ||
			typeof verifyScope !== "function" ||
			types.isProxy(verifyScope) ||
			typeof authorizeHttp !== "function" ||
			types.isProxy(authorizeHttp) ||
			environmentDigest === undefined
		)
			return invalid();
		const claim = Object.freeze({
			actorName: topicOptions.actorName,
			environmentDigest,
		});
		const resourcesValid = () =>
			externals.available() &&
			everyBounded(capturedDocuments, isRivetDocumentRecordBinding) &&
			everyBounded(capturedKv, isRivetKvRecordBinding) &&
			everyBounded(capturedBuckets, isRivetBucketRecordBinding) &&
			everyBounded(captured, (item) =>
				isRivetDurableQueueBinding(item.queue),
			) &&
			everyBounded(capturedJobs, (item) => isRivetJobBinding(item.job)) &&
			everyBounded(capturedSchedules, (item) =>
				isRivetSchedulerBinding(item.scheduler),
			);
		const verify = () => {
			try {
				return (
					resourcesValid() &&
					isRivetSynchronousTrue(
						Reflect.apply(verifyScope, undefined, [claim]),
					) &&
					resourcesValid()
				);
			} catch {
				return false;
			}
		};
		if (!verify()) return invalid();
		const httpOptions = {
			actorName: topicOptions.actorName,
			authorize: authorizeHttp,
			authorizationCoverage: "admission-and-response" as const,
			verifyEntrypoint: verify,
			entrypoint: () => {
				const handler: unknown = Reflect.apply(application, undefined, [
					host,
					documentHost,
					kvHost,
					bucketHost,
					jobsHost,
					schedulesHost,
					externals.access,
				]);
				if (
					isRivetAsyncResult(handler) ||
					typeof handler !== "function" ||
					types.isProxy(handler)
				)
					return invalid();
				return handler as (request: Request) => Response | Promise<Response>;
			},
		};
		if (topicOptions.authorizationTimeoutMs !== undefined)
			Object.defineProperty(httpOptions, "authorizationTimeoutMs", {
				value: topicOptions.authorizationTimeoutMs,
				enumerable: true,
			});
		const http = createRivetHttpActor(httpOptions);
		bound = Object.freeze({ http });
		topiclessApplications.set(bound, verify);
	} else {
		const verifyTopicScope = topicOptions.verifyScope;
		if (
			typeof verifyTopicScope !== "function" ||
			types.isProxy(verifyTopicScope)
		)
			return invalid();
		bound = createRivetBindleTopicBusApplication({
			...topicOptions,
			verifyScope: (claim) =>
				externals.available() &&
				isRivetSynchronousTrue(
					Reflect.apply(verifyTopicScope, undefined, [claim]),
				) &&
				externals.available(),
			application: (topics) =>
				application(
					topics,
					host,
					documentHost,
					kvHost,
					bucketHost,
					jobsHost,
					schedulesHost,
					externals.access,
				),
		});
	}
	const result = Object.freeze({
		application: bound,
		queues: host,
		documents: documentHost,
		kv: kvHost,
		buckets: bucketHost,
		jobs: jobsHost,
		schedules: schedulesHost,
		externals,
	});
	const capture = {
		bindleName,
		applicationName,
		topics: topicGrants,
		externals: externals.claims,
		documents: Object.freeze(capturedDocuments),
		kv: Object.freeze(capturedKv),
		buckets: Object.freeze(capturedBuckets),
		jobs: Object.freeze(
			mapBounded(capturedJobs, ({ resourceName, job }) =>
				Object.freeze({ resourceName, job }),
			),
		),
		schedules: Object.freeze(
			mapBounded(capturedSchedules, ({ resourceName, scheduler }) =>
				Object.freeze({ resourceName, scheduler }),
			),
		),
		queues: Object.freeze(
			mapBounded(captured, ({ resourceName, queue }) =>
				Object.freeze({ resourceName, queue }),
			),
		),
	};
	if (environmentDigest !== undefined)
		Object.defineProperty(capture, "environmentDigest", {
			value: environmentDigest,
			enumerable: true,
		});
	applications.set(result, Object.freeze(capture));
	return result;
}
/* oxlint-enable anti-slop/no-object-parameters, anti-slop/no-runtime-typeof, anti-slop/no-unknown-returns, anti-slop/no-reflect-apply */
