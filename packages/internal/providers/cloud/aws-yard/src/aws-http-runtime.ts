/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-reflect-apply -- SAFETY: host values and application handlers cross a checked runtime boundary. */
import { types } from "node:util";
import type { DurableMessaging } from "@hobo/core";
import type { CryptographyPort } from "@hobo/core/cryptography";
import type { JobPort } from "@hobo/core/job";
import type { NotificationPort } from "@hobo/core/notification";
import {
	type DocumentRecordClaim,
	type EngineBinding,
	inspectAtomicDocumentEngine,
	scopeAtomicDocumentRecords,
} from "@hobo/data-core";
import {
	acceptSynchronousTrue,
	type BoundaryPending,
	createBoundaryDeferred,
	observeBoundary,
	observeOrdinaryPromise,
	raceBoundary,
} from "@hobo/iac-alchemy/node-runtime-boundary";
import type { BindleForAlchemy } from "@hobo/iac-alchemy-contracts/bindle-contract";
import {
	type DurableQueue,
	type DurableQueueLimits,
	inspectAtomicDurableQueue,
} from "@hobo/runtime-core/atomic-durable-queue";
import { inspectAtomicTopicPort } from "@hobo/runtime-core/atomic-topic-port";
import {
	type AsyncBucketWitHost,
	createBindleBucketScopeFromWit,
} from "@hobo/runtime-core/bindle-bucket-host";
import {
	type AsyncKvWitHost,
	type BindleKvScope,
	createBindleKvScopeFromWit,
} from "@hobo/runtime-core/bindle-kv-host";
import { createBindleQueueWitHost } from "@hobo/runtime-core/bindle-queue-host";
import {
	createDurableMessagingLifecycle,
	type DurableMessagingWitHost,
} from "@hobo/runtime-core/durable-messaging-host";
import type { DurableQueueWitHost } from "@hobo/runtime-core/durable-queue-host";
import {
	createJobWitHost,
	type JobWitHost,
} from "@hobo/runtime-core/job-wit-host";
import {
	createNotificationWitHost,
	type NotificationWitHost,
} from "@hobo/runtime-core/notification-wit-host";
import {
	type AwsBatchJobGrant,
	inspectAwsBatchJobSubmitter,
} from "./aws-batch-job.js";
import {
	type AwsKmsGrant,
	inspectAwsKmsCryptography,
} from "./aws-cryptography.js";
import { inspectAwsDynamoDocumentExecutor } from "./aws-document-executor.js";
import { captureAwsHttpGraph } from "./aws-http-graph.js";
import {
	AwsKvError,
	type AwsKvGrant,
	type AwsKvStore,
	inspectAwsDynamoKvStore,
} from "./aws-kv.js";
import { createAwsKvWitHost } from "./aws-kv-wit.js";
import {
	type AwsNotificationGrant,
	inspectAwsNotificationPublisher,
} from "./aws-notification.js";
import {
	inspectAwsQueueAtomicStore,
	inspectAwsTopicAtomicStore,
} from "./aws-queue-atomic-store.js";
import {
	AwsS3Error,
	type AwsS3Grant,
	type AwsS3Store,
	inspectAwsS3Store,
} from "./aws-s3.js";
import { createAwsS3WitHost } from "./aws-s3-wit.js";
import { scopeAwsCryptography } from "./aws-scoped-cryptography.js";
import { scopeAwsJob } from "./aws-scoped-job.js";
import { scopeAwsNotification } from "./aws-scoped-notification.js";
import { scopeAwsQueue } from "./aws-scoped-queue.js";
import {
	type AwsTopicBinding,
	type AwsTopicSubscriptionRequest,
	scopeAwsTopic,
} from "./aws-scoped-topic.js";
import {
	AwsSecretError,
	type AwsSecretGrant,
	type AwsSecretStore,
	inspectAwsSecretStore,
} from "./aws-secret.js";
import { createAwsTopicWitScope } from "./aws-topic-wit.js";

export const AWS_HTTP_MAX_IN_FLIGHT = 32;
export const AWS_HTTP_MAX_RESPONSE_BYTES = 1_048_576;
export const AWS_HTTP_MAX_RESPONSE_HEADERS = 128;
export const AWS_HTTP_MAX_RESPONSE_HEADER_BYTES = 16_384;
export const AWS_HTTP_DEADLINE_MS = 10_000;
export const AWS_JOB_DEADLINE_MS = 3_600_000;
const maxChunks = 1024;
const NativeResponse = Response;
const NativeRequest = Request;
const NativeHeaders = Headers;
const epochNow = Date.now.bind(Date);
const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
const byteLength = Object.getOwnPropertyDescriptor(
	typedArrayPrototype,
	"byteLength",
)?.get;
const byteOffset = Object.getOwnPropertyDescriptor(
	typedArrayPrototype,
	"byteOffset",
)?.get;
const byteBuffer = Object.getOwnPropertyDescriptor(
	typedArrayPrototype,
	"buffer",
)?.get;
const contextBindings = new WeakMap<object, AwsHttpBindings>();
const weakGet = WeakMap.prototype.get;
const weakSet = WeakMap.prototype.set;
const apply = Reflect.apply;
const arraySome = Array.prototype.some;
const define = Object.defineProperty;
const freeze = Object.freeze;
const schedule = setTimeout;
const cancelTimer = clearTimeout;
const mapGet = Map.prototype.get;
const mapSet = Map.prototype.set;
const arrayPush = Array.prototype.push;
const arrayIncludes = Array.prototype.includes;
const responseStatus = Object.getOwnPropertyDescriptor(
	Response.prototype,
	"status",
)?.get;
const responseBody = Object.getOwnPropertyDescriptor(
	Response.prototype,
	"body",
)?.get;
const responseHeaders = Object.getOwnPropertyDescriptor(
	Response.prototype,
	"headers",
)?.get;
const requestMethod = Object.getOwnPropertyDescriptor(
	Request.prototype,
	"method",
)?.get;
const headersGet = Headers.prototype.get;
const headersForEach = Headers.prototype.forEach;
const headersAppend = Headers.prototype.append;
const headersGetSetCookie = Headers.prototype.getSetCookie;
const responseStatusText = Object.getOwnPropertyDescriptor(
	Response.prototype,
	"statusText",
)?.get;
const getReader = ReadableStream.prototype.getReader;
const cancelStream = ReadableStream.prototype.cancel;
const read = ReadableStreamDefaultReader.prototype.read;
const cancel = ReadableStreamDefaultReader.prototype.cancel;
const release = ReadableStreamDefaultReader.prototype.releaseLock;
const bytesSet = Uint8Array.prototype.set;
const nonThenable: PropertyDescriptor = Object.create(null);
nonThenable.value = undefined;
nonThenable.writable = false;
nonThenable.enumerable = false;
nonThenable.configurable = false;
freeze(nonThenable);

type Json =
	| string
	| number
	| boolean
	| null
	| Json[]
	| { readonly [key: string]: Json };
type FetchHandler = (request: Request) => Response | Promise<Response>;
type EntrypointResult =
	| Json
	| { readonly [key: string]: Json | undefined }
	| FetchHandler
	| { readonly fetch: FetchHandler };
export interface AwsContextRef {
	connector(...args: never[]): object;
}
export interface AwsConnectorBinding {
	readonly kind: "connector";
}
export interface AwsBindleContext extends AwsContextRef {
	connector(binding: AwsConnectorBinding): never;
}
export interface AwsHttpBindings {
	data(name: string): EngineBinding["records"];
	job(name: string): JobPort;
	jobWit(name: string): JobWitHost;
	kv(name: string): AwsKvStore;
	kvWit(name: string): AsyncKvWitHost;
	bucket(name: string): AwsS3Store;
	bucketWit(name: string): AsyncBucketWitHost;
	secret(name: string): AwsSecretStore;
	queue(name: string): DurableQueue;
	queueWit(name: string): DurableQueueWitHost;
	topic(name: string): AwsTopicBinding;
	topicWit(name: string): DurableMessagingWitHost;
	topicsWit(): DurableMessagingWitHost;
	notify(name: string): NotificationPort;
	notifyWit(name: string): NotificationWitHost;
	crypto(name: string): CryptographyPort;
}
export type AwsHttpEntrypoint = (
	context?: AwsBindleContext,
) => EntrypointResult;
export type AwsHttpBindingClaim = Readonly<
	{ bindleName: string; applicationName: string; resourceName: string } & (
		| { kind: "kv"; grant: AwsKvGrant }
		| { kind: "job"; grant: AwsBatchJobGrant }
		| {
				kind: "data";
				grant: AwsKvGrant;
				allow: readonly ("read" | "write")[];
				request?: DocumentRecordClaim;
		  }
		| {
				kind: "topic";
				grant: AwsKvGrant;
				topic: string;
				semanticDigest: string;
				tenant: string;
				instance: string;
				busTopics: readonly string[];
				allow: readonly string[];
				request?: AwsTopicSubscriptionRequest;
		  }
		| { kind: "bucket"; grant: AwsS3Grant }
		| { kind: "secret"; grant: AwsSecretGrant }
		| { kind: "notify"; grant: AwsNotificationGrant }
		| { kind: "crypto"; grant: AwsKmsGrant }
		| {
				kind: "queue";
				grant: AwsKvGrant;
				limits: DurableQueueLimits;
				allow: readonly string[];
		  }
	)
>;
export interface AwsBindleApplication {
	fetch(request: Request): Promise<Response>;
}

export function awsHttpBindings(context?: AwsContextRef): AwsHttpBindings {
	if (context === undefined || types.isProxy(context))
		throw new Error("AWS Bindle context is unavailable");
	const result: AwsHttpBindings | undefined = apply(weakGet, contextBindings, [
		context,
	]);
	if (!result) throw new Error("AWS Bindle context is unavailable");
	return result;
}
function protect(response: Response): Response {
	define(response, "then", nonThenable);
	return response;
}
const fallbackUnavailable = freeze(
	protect(new NativeResponse(null, { status: 503 })),
);
function unavailable(): Response {
	try {
		const response = new NativeResponse(null, { status: 503 });
		if (!responseStatus || apply(responseStatus, response, []) !== 503)
			return fallbackUnavailable;
		return protect(response);
	} catch {
		return fallbackUnavailable;
	}
}
function validResponse(value: unknown): value is Response {
	if (
		typeof value !== "object" ||
		value === null ||
		types.isProxy(value) ||
		!responseStatus ||
		!responseBody ||
		!responseHeaders ||
		!responseStatusText
	)
		return false;
	try {
		apply(responseStatus, value, []);
		apply(responseBody, value, []);
		apply(responseHeaders, value, []);
		apply(responseStatusText, value, []);
		return true;
	} catch {
		return false;
	}
}
async function bufferResponse(
	response: Response,
	request: Request,
): Promise<Response> {
	if (
		!responseStatus ||
		!responseBody ||
		!responseHeaders ||
		!responseStatusText ||
		!requestMethod
	)
		throw new Error("invalid response");
	const status: number = apply(responseStatus, response, []);
	const statusText: string = apply(responseStatusText, response, []);
	const originalHeaders: Headers = apply(responseHeaders, response, []);
	const headers = new NativeHeaders();
	let headerCount = 0;
	let headerBytes = 0;
	const encoder = new TextEncoder();
	const appendHeader = (name: string, value: string) => {
		headerCount++;
		if (name.length + value.length > AWS_HTTP_MAX_RESPONSE_HEADER_BYTES)
			throw new Error("response headers too large");
		headerBytes += encoder.encode(name).length + encoder.encode(value).length;
		if (
			headerCount > AWS_HTTP_MAX_RESPONSE_HEADERS ||
			headerBytes > AWS_HTTP_MAX_RESPONSE_HEADER_BYTES
		)
			throw new Error("response headers too large");
		apply(headersAppend, headers, [name, value]);
	};
	apply(headersForEach, originalHeaders, [
		(value: string, name: string) => {
			if (name !== "set-cookie") appendHeader(name, value);
		},
	]);
	const cookies: string[] = apply(headersGetSetCookie, originalHeaders, []);
	for (let index = 0; index < cookies.length; index++) {
		const cookie = cookies[index];
		if (cookie === undefined) throw new Error("invalid cookie header");
		appendHeader("set-cookie", cookie);
	}

	if (statusText.length > 256)
		throw new Error("response status text too large");
	const body: ReadableStream<Uint8Array> | null = apply(
		responseBody,
		response,
		[],
	);
	const declaredLength: string | null = apply(headersGet, headers, [
		"content-length",
	]);
	if (declaredLength !== null && !/^(0|[1-9][0-9]*)$/u.test(declaredLength))
		throw new Error("invalid content length");
	const method: string = apply(requestMethod, request, []);
	if (body === null) {
		if (
			declaredLength !== null &&
			declaredLength !== "0" &&
			method !== "HEAD" &&
			status !== 304
		)
			throw new Error("invalid content length");
		return protect(new NativeResponse(null, { status, statusText, headers }));
	}
	// SAFETY: getReader is invoked on a native response body without BYOB options.
	const reader = apply(
		getReader,
		body,
		[],
	) as ReadableStreamDefaultReader<Uint8Array>;
	const chunks: Uint8Array[] = [];
	let total = 0;
	let complete = false;
	try {
		for (let count = 0; count <= maxChunks; count++) {
			const part: ReadableStreamReadResult<Uint8Array> = await apply(
				read,
				reader,
				[],
			);
			if (part.done) {
				complete = true;
				break;
			}
			if (count === maxChunks) throw new Error("response has too many chunks");
			if (
				!(part.value instanceof Uint8Array) ||
				types.isProxy(part.value) ||
				!byteLength ||
				!byteOffset ||
				!byteBuffer
			)
				throw new Error("invalid response bytes");
			const length: number = apply(byteLength, part.value, []);
			const offset: number = apply(byteOffset, part.value, []);
			const buffer: unknown = apply(byteBuffer, part.value, []);
			if (
				length > AWS_HTTP_MAX_RESPONSE_BYTES - total ||
				!(buffer instanceof ArrayBuffer)
			)
				throw new Error("response too large");
			total += length;
			chunks[chunks.length] = new Uint8Array(
				new Uint8Array(buffer, offset, length),
			);
		}
		if (!complete) throw new Error("response has too many chunks");
	} finally {
		if (!complete) {
			try {
				await apply(cancel, reader, []);
			} catch {}
		}
		try {
			apply(release, reader, []);
		} catch {}
	}
	if (declaredLength !== null && declaredLength !== String(total))
		throw new Error("invalid content length");
	const bytes = new Uint8Array(total);
	let written = 0;
	for (let index = 0; index < chunks.length; index++) {
		const chunk = chunks[index];
		if (chunk === undefined || !byteLength)
			throw new Error("invalid response bytes");
		const chunkLength: number = apply(byteLength, chunk, []);
		if (chunkLength > total - written)
			throw new Error("invalid response bytes");
		apply(bytesSet, bytes, [chunk, written]);
		written += chunkLength;
	}
	if (written !== total) throw new Error("invalid response bytes");
	return protect(new NativeResponse(bytes, { status, statusText, headers }));
}
async function bufferResponseSafely(
	response: Response,
	request: Request,
): Promise<Response> {
	try {
		return await bufferResponse(response, request);
	} catch {
		try {
			const body: ReadableStream<Uint8Array> | null = responseBody
				? apply(responseBody, response, [])
				: null;
			if (body) await apply(cancelStream, body, []);
		} catch {}
		throw new Error("response could not be buffered");
	}
}
function responseFrom(value: unknown): BoundaryPending<Response> {
	const result = createBoundaryDeferred<Response>();
	if (validResponse(value)) result.resolve(value);
	else if (
		!observeOrdinaryPromise(
			value,
			(response) =>
				validResponse(response)
					? result.resolve(response)
					: result.reject(new Error("invalid response")),
			() => result.reject(new Error("handler failed")),
		)
	)
		result.reject(new Error("invalid handler result"));
	return result.promise;
}

function samePermissions(
	left: readonly string[],
	right: readonly string[],
): boolean {
	if (left.length !== right.length || left.length > 256) return false;
	for (let index = 0; index < left.length; index++) {
		const value = left[index];
		if (typeof value !== "string" || !apply(arrayIncludes, right, [value]))
			return false;
		for (let prior = 0; prior < index; prior++)
			if (left[prior] === value) return false;
	}
	return true;
}

export function createAwsBindleApplication<Requirements>(
	options: {
		readonly bindle: BindleForAlchemy<AwsHttpEntrypoint, Requirements>;
		readonly applicationName: string;
		readonly stores: Readonly<
			Record<
				string,
				| AwsKvStore
				| AwsS3Store
				| AwsSecretStore
				| DurableQueue
				| DurableMessaging
				| NotificationPort
				| CryptographyPort
				| JobPort
				| EngineBinding
			>
		>;
		readonly verifyBinding: (claim: AwsHttpBindingClaim) => boolean;
	},
	rootKind: "http" | "job" = "http",
): AwsBindleApplication {
	if (
		!options ||
		types.isProxy(options) ||
		Reflect.ownKeys(options).length !== 4 ||
		apply(
			arraySome,
			["bindle", "applicationName", "stores", "verifyBinding"],
			[
				(key: string) => {
					const field = Object.getOwnPropertyDescriptor(options, key);
					return !field || !Object.hasOwn(field, "value") || !field.enumerable;
				},
			],
		) ||
		!options.bindle ||
		types.isProxy(options.bindle) ||
		!options.stores ||
		typeof options.stores !== "object" ||
		types.isProxy(options.stores) ||
		Array.isArray(options.stores) ||
		typeof options.verifyBinding !== "function" ||
		types.isProxy(options.verifyBinding)
	)
		throw new Error("invalid AWS application options");
	const { bindle, applicationName, verifyBinding } = options;
	const graph = captureAwsHttpGraph(bindle, applicationName, rootKind);
	const { entrypoint } = graph;
	if (
		Object.getOwnPropertySymbols(options.stores).length !== 0 ||
		Reflect.ownKeys(options.stores).length !== graph.bindings.length
	)
		throw new Error("AWS application dependencies are incomplete");
	const physicalIdentities = new Map<string, AwsHttpBindingClaim>();
	const entries: {
		name: string;
		claim: AwsHttpBindingClaim;
		store:
			| AwsKvStore
			| AwsS3Store
			| AwsSecretStore
			| DurableQueue
			| DurableMessaging
			| NotificationPort
			| CryptographyPort
			| JobPort
			| EngineBinding;
	}[] = [];
	for (let index = 0; index < graph.bindings.length; index++) {
		const binding = graph.bindings[index];
		if (!binding) throw new Error("AWS application dependency is invalid");
		const { name } = binding;
		const field = Object.getOwnPropertyDescriptor(options.stores, name);
		if (!field || !Object.hasOwn(field, "value") || !field.enumerable)
			throw new Error("AWS application dependency is invalid");
		const kv = inspectAwsDynamoKvStore(field.value);
		const bucket = inspectAwsS3Store(field.value);
		const secret = inspectAwsSecretStore(field.value);
		const notification = inspectAwsNotificationPublisher(field.value);
		const cryptography = inspectAwsKmsCryptography(field.value);
		const queue = inspectAtomicDurableQueue(field.value);
		const queueGrant =
			queue === undefined ? undefined : inspectAwsQueueAtomicStore(queue.store);
		const topic = inspectAtomicTopicPort(field.value);
		const topicGrant =
			topic === undefined ? undefined : inspectAwsTopicAtomicStore(topic.store);
		const document = inspectAtomicDocumentEngine(field.value);
		const documentGrant = document
			? inspectAwsDynamoDocumentExecutor(document.executor)
			: undefined;
		const job = inspectAwsBatchJobSubmitter(field.value);
		const claim =
			job &&
			binding.kind === "job" &&
			samePermissions(binding.allow, ["submit"])
				? Object.freeze({
						bindleName: graph.bindleName,
						applicationName,
						resourceName: name,
						kind: "job" as const,
						grant: job,
					})
				: document &&
						documentGrant &&
						binding.kind === "data" &&
						apply(arrayIncludes, documentGrant.allow, ["get"]) &&
						(!apply(arrayIncludes, binding.allow, ["write"]) ||
							(apply(arrayIncludes, documentGrant.allow, ["set"]) &&
								apply(arrayIncludes, documentGrant.allow, ["delete"])))
					? Object.freeze({
							bindleName: graph.bindleName,
							applicationName,
							resourceName: name,
							kind: "data" as const,
							grant: documentGrant,
							allow: binding.allow as readonly ("read" | "write")[],
						})
					: topic &&
							topicGrant &&
							binding.kind === "topic" &&
							(binding.busTopics === undefined ||
								(topic.topic === name &&
									samePermissions(binding.busTopics, topic.topics))) &&
							binding.allow.length > 0 &&
							apply(arrayIncludes, topicGrant.allow, ["get"]) &&
							apply(arrayIncludes, topicGrant.allow, ["set"])
						? Object.freeze({
								bindleName: graph.bindleName,
								applicationName,
								resourceName: name,
								kind: "topic" as const,
								grant: topicGrant,
								topic: topic.topic,
								semanticDigest: topic.semanticDigest,
								tenant: topic.tenant,
								instance: topic.instance,
								busTopics: binding.busTopics ?? freeze([]),
								allow: binding.allow,
							})
						: kv &&
								binding.kind === "kv" &&
								samePermissions(binding.allow, kv.allow)
							? Object.freeze({
									bindleName: graph.bindleName,
									applicationName,
									resourceName: name,
									kind: "kv" as const,
									grant: kv,
								})
							: bucket &&
									binding.kind === "bucket" &&
									samePermissions(binding.allow, bucket.allow)
								? Object.freeze({
										bindleName: graph.bindleName,
										applicationName,
										resourceName: name,
										kind: "bucket" as const,
										grant: bucket,
									})
								: secret &&
										binding.kind === "secret" &&
										samePermissions(binding.allow, secret.allow)
									? Object.freeze({
											bindleName: graph.bindleName,
											applicationName,
											resourceName: name,
											kind: "secret" as const,
											grant: secret,
										})
									: queue &&
											queueGrant &&
											binding.kind === "queue" &&
											apply(arrayIncludes, queueGrant.allow, ["get"]) &&
											apply(arrayIncludes, queueGrant.allow, ["set"])
										? Object.freeze({
												bindleName: graph.bindleName,
												applicationName,
												resourceName: name,
												kind: "queue" as const,
												grant: queueGrant,
												limits: queue.limits,
												allow: binding.allow,
											})
										: notification &&
												binding.kind === "notify" &&
												samePermissions(binding.allow, ["send"])
											? Object.freeze({
													bindleName: graph.bindleName,
													applicationName,
													resourceName: name,
													kind: "notify" as const,
													grant: notification,
												})
											: cryptography &&
													binding.kind === "crypto" &&
													samePermissions(binding.allow, cryptography.allow)
												? Object.freeze({
														bindleName: graph.bindleName,
														applicationName,
														resourceName: name,
														kind: "crypto" as const,
														grant: cryptography,
													})
												: undefined;
		if (!claim)
			throw new Error("AWS store does not match its declared dependency");
		const identity =
			claim.kind === "kv" ||
			claim.kind === "queue" ||
			claim.kind === "topic" ||
			claim.kind === "data"
				? `kv|${claim.grant.partition}|${claim.grant.accountId}|${claim.grant.region}|${claim.grant.tableName}`
				: claim.kind === "bucket"
					? `bucket|${claim.grant.bucketName}`
					: claim.kind === "job"
						? `batch|${claim.grant.partition}|${claim.grant.accountId}|${claim.grant.region}|${claim.grant.queueName}`
						: claim.kind === "notify"
							? `sns|${claim.grant.partition}|${claim.grant.accountId}|${claim.grant.region}|${claim.grant.topicName}`
							: claim.kind === "crypto"
								? `kms|${claim.grant.partition}|${claim.grant.accountId}|${claim.grant.region}|${claim.grant.keyId}`
								: `secret|${claim.grant.secretArn}`;
		const previous: AwsHttpBindingClaim | undefined = apply(
			mapGet,
			physicalIdentities,
			[identity],
		);
		if (
			previous !== undefined &&
			!(
				previous.kind === "topic" &&
				claim.kind === "topic" &&
				claim.busTopics.length > 0 &&
				samePermissions(previous.busTopics, claim.busTopics) &&
				previous.tenant === claim.tenant &&
				previous.instance === claim.instance &&
				previous.semanticDigest === claim.semanticDigest &&
				previous.grant.resourceEpoch === claim.grant.resourceEpoch &&
				previous.grant.grantEpoch === claim.grant.grantEpoch
			)
		)
			throw new Error("AWS store identities must be unique");
		apply(mapSet, physicalIdentities, [identity, claim]);
		apply(arrayPush, entries, [{ name, claim, store: field.value }]);
	}
	for (let left = 0; left < entries.length; left++) {
		const first = entries[left]?.claim;
		if (first?.kind !== "topic" || first.busTopics.length === 0) continue;
		for (let right = left + 1; right < entries.length; right++) {
			const second = entries[right]?.claim;
			if (
				second?.kind === "topic" &&
				samePermissions(first.busTopics, second.busTopics) &&
				(first.grant.tableName !== second.grant.tableName ||
					first.grant.partition !== second.grant.partition ||
					first.grant.accountId !== second.grant.accountId ||
					first.grant.region !== second.grant.region)
			)
				throw new Error("AWS topic bus tables must match");
		}
	}

	const verified = (claim: AwsHttpBindingClaim) => {
		try {
			return acceptSynchronousTrue(verifyBinding(claim));
		} catch {
			return false;
		}
	};
	const verifiedAll = () => {
		for (let index = 0; index < entries.length; index++) {
			const entry = entries[index];
			if (!entry || !verified(entry.claim)) return false;
		}
		return true;
	};
	if (!verifiedAll()) throw new Error("AWS binding is not authorized");
	let inFlight = 0;
	const topicLifecycle = createDurableMessagingLifecycle({
		maxInFlight: AWS_HTTP_MAX_IN_FLIGHT,
	});
	return Object.freeze({
		async fetch(request: Request): Promise<Response> {
			if (
				!(request instanceof NativeRequest) ||
				types.isProxy(request) ||
				!verifiedAll() ||
				inFlight >= AWS_HTTP_MAX_IN_FLIGHT
			)
				return unavailable();
			let active = true;
			const kvScopes = new Map<string, BindleKvScope>();
			const kvScopeList: BindleKvScope[] = [];
			const bucketScopes = new Map<
				string,
				ReturnType<typeof createBindleBucketScopeFromWit>
			>();
			const bucketScopeList: ReturnType<
				typeof createBindleBucketScopeFromWit
			>[] = [];
			const queueScopes = new Map<
				string,
				ReturnType<typeof createBindleQueueWitHost>
			>();
			const queueScopeList: ReturnType<typeof createBindleQueueWitHost>[] = [];
			const topicScopes = new Map<
				string,
				ReturnType<typeof createAwsTopicWitScope>
			>();
			const topicScopeList: ReturnType<typeof createAwsTopicWitScope>[] = [];
			const notificationScopes = new Map<string, NotificationWitHost>();
			const notificationScopeList: NotificationWitHost[] = [];
			const jobScopes = new Map<string, JobWitHost>();
			const jobScopeList: JobWitHost[] = [];
			let allTopicsScope: ReturnType<typeof createAwsTopicWitScope> | undefined;
			const revokeScopes = () => {
				active = false;
				for (let index = 0; index < kvScopeList.length; index++)
					kvScopeList[index]?.revoke();
				for (let index = 0; index < bucketScopeList.length; index++)
					bucketScopeList[index]?.revoke();
				for (let index = 0; index < queueScopeList.length; index++)
					queueScopeList[index]?.revoke();
				for (let index = 0; index < topicScopeList.length; index++)
					topicScopeList[index]?.revoke();
				for (let index = 0; index < notificationScopeList.length; index++)
					notificationScopeList[index]?.revoke();
				for (let index = 0; index < jobScopeList.length; index++)
					jobScopeList[index]?.revoke();
			};
			const live = (claim: AwsHttpBindingClaim) => active && verified(claim);
			const createTopicScope = (selected?: (typeof entries)[number]) => {
				const members: Parameters<
					typeof createAwsTopicWitScope
				>[0]["members"][number][] = [];
				const memberNames: string[] = [];
				for (let index = 0; index < entries.length; index++) {
					const entry = entries[index];
					if (entry?.claim.kind !== "topic") continue;
					if (selected?.claim.kind === "topic") {
						const group = selected.claim.busTopics;
						if (
							group.length === 0
								? entry !== selected
								: !samePermissions(group, entry.claim.busTopics)
						)
							continue;
					}
					const claim = entry.claim;
					apply(arrayPush, members, [
						{
							port: entry.store as DurableMessaging,
							topic: claim.topic,
							allow: claim.allow,
							current: (request?: AwsTopicSubscriptionRequest) =>
								active &&
								verifiedAll() &&
								(request === undefined
									? verified(claim)
									: verified(freeze({ ...claim, request }))) &&
								active,
						},
					]);
					apply(arrayPush, memberNames, [entry.name]);
				}
				if (members.length === 0)
					throw new Error("topic binding is unavailable");
				const scope = createAwsTopicWitScope({
					members,
					lifecycle: topicLifecycle,
				});
				apply(arrayPush, topicScopeList, [scope]);
				return { scope, memberNames };
			};
			const scoped = new Map<
				string,
				{
					kind:
						| "kv"
						| "bucket"
						| "secret"
						| "queue"
						| "topic"
						| "notify"
						| "crypto"
						| "data"
						| "job";
					store:
						| AwsKvStore
						| AwsS3Store
						| AwsSecretStore
						| DurableQueue
						| DurableMessaging
						| NotificationPort
						| CryptographyPort
						| EngineBinding["records"]
						| JobPort;
				}
			>();
			for (let index = 0; index < entries.length; index++) {
				const entry = entries[index];
				if (!entry) return unavailable();
				const claim = entry.claim;
				if (claim.kind === "data") {
					const document = inspectAtomicDocumentEngine(entry.store);
					if (!document) return unavailable();
					const scope = scopeAtomicDocumentRecords(document.records, {
						allow: claim.allow,
						verify: (request) =>
							active && verified(freeze({ ...claim, request })) && active,
					});
					apply(mapSet, scoped, [
						entry.name,
						{ kind: "data", store: scope.records },
					]);
				} else if (claim.kind === "queue") {
					const store = entry.store as DurableQueue;
					apply(mapSet, scoped, [
						entry.name,
						{
							kind: "queue",
							store: scopeAwsQueue(store, claim.limits, claim.allow, () =>
								live(claim),
							),
						},
					]);
				} else if (claim.kind === "topic") {
					const store = entry.store as DurableMessaging;
					apply(mapSet, scoped, [
						entry.name,
						{
							kind: "topic",
							store: scopeAwsTopic(
								store,
								claim.topic,
								claim.allow,
								(request) =>
									request === undefined
										? live(claim)
										: active &&
											verified(freeze({ ...claim, request })) &&
											active,
							),
						},
					]);
				} else if (claim.kind === "job") {
					const store = entry.store as JobPort;
					apply(mapSet, scoped, [
						entry.name,
						{ kind: "job", store: scopeAwsJob(store, () => live(claim)) },
					]);
				} else if (claim.kind === "notify") {
					const store = entry.store as NotificationPort;
					apply(mapSet, scoped, [
						entry.name,
						{
							kind: "notify",
							store: scopeAwsNotification(store, () => live(claim)),
						},
					]);
				} else if (claim.kind === "crypto") {
					const store = entry.store as CryptographyPort;
					apply(mapSet, scoped, [
						entry.name,
						{
							kind: "crypto",
							store: scopeAwsCryptography(store, () => live(claim)),
						},
					]);
				} else if (claim.kind === "kv") {
					// SAFETY: the store's KV brand and matching claim were checked at construction.
					const store = entry.store as AwsKvStore;
					const before = () => {
						if (!live(claim))
							throw new AwsKvError(
								"AWS_KV_DENIED",
								"request grant is unavailable",
							);
					};
					const after = (mutation: boolean) => {
						if (!live(claim))
							throw new AwsKvError(
								mutation
									? "AWS_KV_MUTATION_OUTCOME_UNKNOWN"
									: "AWS_KV_READ_UNAVAILABLE",
								"request grant changed",
							);
					};
					apply(mapSet, scoped, [
						entry.name,
						{
							kind: "kv",
							store: Object.freeze({
								async get(key: string) {
									before();
									const value = await store.get(key);
									after(false);
									return value;
								},
								async exists(key: string) {
									before();
									const value = await store.exists(key);
									after(false);
									return value;
								},
								async set(value: Parameters<AwsKvStore["set"]>[0]) {
									before();
									await store.set(value);
									after(true);
								},
								async delete(key: string) {
									before();
									await store.delete(key);
									after(true);
								},
							}),
						},
					]);
				} else if (claim.kind === "bucket") {
					// SAFETY: the store's S3 brand and matching claim were checked at construction.
					const store = entry.store as AwsS3Store;
					const before = () => {
						if (!live(claim))
							throw new AwsS3Error(
								"AWS_S3_DENIED",
								"request grant is unavailable",
							);
					};
					const after = (mutation: boolean) => {
						if (!live(claim))
							throw new AwsS3Error(
								mutation
									? "AWS_S3_MUTATION_OUTCOME_UNKNOWN"
									: "AWS_S3_READ_UNAVAILABLE",
								"request grant changed",
							);
					};
					apply(mapSet, scoped, [
						entry.name,
						{
							kind: "bucket",
							store: Object.freeze({
								async read(key: string) {
									before();
									const value = await store.read(key);
									after(false);
									return value;
								},
								async write(value: Parameters<AwsS3Store["write"]>[0]) {
									before();
									await store.write(value);
									after(true);
								},
								async delete(key: string) {
									before();
									await store.delete(key);
									after(true);
								},
							}),
						},
					]);
				} else {
					const store = entry.store as AwsSecretStore;
					const before = () => {
						if (!live(claim))
							throw new AwsSecretError(
								"AWS_SECRET_DENIED",
								"request grant is unavailable",
							);
					};
					const after = (versionId?: string) => {
						if (!live(claim))
							throw new AwsSecretError(
								versionId === undefined
									? "AWS_SECRET_READ_UNAVAILABLE"
									: "AWS_SECRET_MUTATION_OUTCOME_UNKNOWN",
								"request grant changed",
								versionId,
							);
					};
					apply(mapSet, scoped, [
						entry.name,
						{
							kind: "secret",
							store: Object.freeze({
								async put(value: Uint8Array, versionId: string) {
									before();
									const result = await store.put(value, versionId);
									after(versionId);
									return result;
								},
								async access() {
									before();
									const result = await store.access();
									after();
									return result;
								},
								async accessVersion(versionId: string) {
									before();
									const result = await store.accessVersion(versionId);
									after();
									return result;
								},
								async listVersions() {
									before();
									const result = await store.listVersions();
									after();
									return result;
								},
							}),
						},
					]);
				}
			}
			const context: AwsBindleContext = Object.freeze({
				connector: () => {
					throw new Error("connectors are unsupported");
				},
			});
			const resources: AwsHttpBindings = Object.freeze({
				job(name: string) {
					const item = apply(mapGet, scoped, [name]) as
						| { kind: string; store: JobPort }
						| undefined;
					if (!active || item?.kind !== "job")
						throw new Error("job binding is unavailable");
					return item.store;
				},
				jobWit(name: string) {
					if (!active) throw new Error("job binding is unavailable");
					const existing: JobWitHost | undefined = apply(mapGet, jobScopes, [
						name,
					]);
					if (existing) return existing;
					const item = apply(mapGet, scoped, [name]) as
						| { kind: string; store: JobPort }
						| undefined;
					let selected: (typeof entries)[number] | undefined;
					for (let index = 0; index < entries.length; index++) {
						const entry = entries[index];
						if (entry?.name === name && entry.claim.kind === "job")
							selected = entry;
					}
					if (item?.kind !== "job" || selected?.claim.kind !== "job")
						throw new Error("job binding is unavailable");
					const claim = selected.claim;
					const host = createJobWitHost(item.store, {
						maxInFlight: AWS_HTTP_MAX_IN_FLIGHT,
						timeoutMs: AWS_HTTP_DEADLINE_MS,
						verify: () => live(claim),
					});
					apply(mapSet, jobScopes, [name, host]);
					apply(arrayPush, jobScopeList, [host]);
					return host;
				},
				data(name: string) {
					const item = apply(mapGet, scoped, [name]) as
						| { kind: string; store: EngineBinding["records"] }
						| undefined;
					if (!active || item?.kind !== "data")
						throw new Error("document binding is unavailable");
					return item.store;
				},
				kv(name: string) {
					// SAFETY: scoped is the private map populated with checked entries.
					const item:
						| {
								kind:
									| "kv"
									| "bucket"
									| "secret"
									| "queue"
									| "notify"
									| "crypto";
								store:
									| AwsKvStore
									| AwsS3Store
									| AwsSecretStore
									| DurableQueue
									| DurableMessaging
									| NotificationPort
									| CryptographyPort;
						  }
						| undefined = apply(mapGet, scoped, [name]);
					if (!active || item?.kind !== "kv")
						throw new Error("KV binding is unavailable");
					// SAFETY: the scoped entry's kind was checked above.
					return item.store as AwsKvStore;
				},
				kvWit(name: string) {
					const store = resources.kv(name);
					const previous: BindleKvScope | undefined = apply(mapGet, kvScopes, [
						name,
					]);
					if (previous) return previous.wit;
					let binding: (typeof graph.bindings)[number] | undefined;
					for (let index = 0; index < graph.bindings.length; index++) {
						const candidate = graph.bindings[index];
						if (candidate?.name === name && candidate.kind === "kv") {
							binding = candidate;
							break;
						}
					}
					if (!binding) throw new Error("KV binding is unavailable");
					const scope = createBindleKvScopeFromWit(
						{
							bindleName: graph.bindleName,
							applicationName,
							resources: {
								[applicationName]: {
									name: applicationName,
									kind: "application",
									declaredAllow: [],
									dependsOn: ["kv"],
								},
								[name]: {
									name,
									kind: "kv",
									declaredAllow: binding.allow,
									dependsOn: [],
								},
							},
							edges: [{ from: applicationName, to: name }],
						},
						name,
						createAwsKvWitHost(store),
						{
							maxInFlight: 32,
							timeoutMs: AWS_HTTP_DEADLINE_MS,
							verify: () => active && verifiedAll(),
						},
					);
					apply(mapSet, kvScopes, [name, scope]);
					apply(arrayPush, kvScopeList, [scope]);
					return scope.wit;
				},
				bucket(name: string) {
					// SAFETY: scoped is the private map populated with checked entries.
					const item:
						| {
								kind:
									| "kv"
									| "bucket"
									| "secret"
									| "queue"
									| "notify"
									| "crypto";
								store:
									| AwsKvStore
									| AwsS3Store
									| AwsSecretStore
									| DurableQueue
									| DurableMessaging
									| NotificationPort
									| CryptographyPort;
						  }
						| undefined = apply(mapGet, scoped, [name]);
					if (!active || item?.kind !== "bucket")
						throw new Error("bucket binding is unavailable");
					// SAFETY: the scoped entry's kind was checked above.
					return item.store as AwsS3Store;
				},
				bucketWit(name: string) {
					const store = resources.bucket(name);
					const previous:
						| ReturnType<typeof createBindleBucketScopeFromWit>
						| undefined = apply(mapGet, bucketScopes, [name]);
					if (previous) return previous.wit;
					let binding: (typeof graph.bindings)[number] | undefined;
					for (let index = 0; index < graph.bindings.length; index++) {
						const candidate = graph.bindings[index];
						if (candidate?.name === name && candidate.kind === "bucket") {
							binding = candidate;
							break;
						}
					}
					if (!binding) throw new Error("bucket binding is unavailable");
					const scope = createBindleBucketScopeFromWit(
						{
							bindleName: graph.bindleName,
							applicationName,
							resources: {
								[applicationName]: {
									name: applicationName,
									kind: "application",
									declaredAllow: [],
									dependsOn: ["bucket"],
								},
								[name]: {
									name,
									kind: "bucket",
									declaredAllow: binding.allow,
									dependsOn: [],
								},
							},
							edges: [{ from: applicationName, to: name }],
						},
						name,
						createAwsS3WitHost(store),
						{
							maxInFlight: 32,
							timeoutMs: AWS_HTTP_DEADLINE_MS,
							verify: () => active && verifiedAll(),
						},
					);
					apply(mapSet, bucketScopes, [name, scope]);
					apply(arrayPush, bucketScopeList, [scope]);
					return scope.wit;
				},
				queue(name: string) {
					const item:
						| {
								kind:
									| "kv"
									| "bucket"
									| "secret"
									| "queue"
									| "notify"
									| "crypto";
								store:
									| AwsKvStore
									| AwsS3Store
									| AwsSecretStore
									| DurableQueue
									| DurableMessaging
									| NotificationPort
									| CryptographyPort;
						  }
						| undefined = apply(mapGet, scoped, [name]);
					if (!active || item?.kind !== "queue")
						throw new Error("queue binding is unavailable");
					return item.store as DurableQueue;
				},
				queueWit(name: string) {
					if (!active) throw new Error("queue binding is unavailable");
					const existing:
						| ReturnType<typeof createBindleQueueWitHost>
						| undefined = apply(mapGet, queueScopes, [name]);
					if (existing) return existing.queue(name);
					const item = apply(mapGet, scoped, [name]) as
						| { kind: string; store: DurableQueue }
						| undefined;
					let claim:
						| Extract<AwsHttpBindingClaim, { kind: "queue" }>
						| undefined;
					for (let index = 0; index < entries.length; index++) {
						const entry = entries[index];
						if (entry?.name === name && entry.claim.kind === "queue")
							claim = entry.claim;
					}
					if (item?.kind !== "queue" || !claim)
						throw new Error("queue binding is unavailable");
					const scope = createBindleQueueWitHost(
						{
							bindleName: graph.bindleName,
							applicationName,
							resources: {
								[applicationName]: {
									kind: "application",
									name: applicationName,
									declaredAllow: [],
									dependsOn: ["queue"],
								},
								[name]: {
									kind: "queue",
									name,
									declaredAllow: claim.allow,
									dependsOn: [],
								},
							},
							edges: [{ from: applicationName, to: name }],
						},
						[
							{
								resourceName: name,
								port: item.store,
								limits: claim.limits,
								maxInFlight: AWS_HTTP_MAX_IN_FLIGHT,
								timeoutMs: AWS_HTTP_DEADLINE_MS,
							},
						],
						{ now: epochNow, verify: () => active && verifiedAll() },
					);
					apply(mapSet, queueScopes, [name, scope]);
					apply(arrayPush, queueScopeList, [scope]);
					return scope.queue(name);
				},
				topic(name: string) {
					const item = apply(mapGet, scoped, [name]) as
						| { kind: string; store: AwsTopicBinding }
						| undefined;
					if (!active || item?.kind !== "topic")
						throw new Error("topic binding is unavailable");
					return item.store;
				},
				topicWit(name: string) {
					if (!active) throw new Error("topic binding is unavailable");
					const existing:
						| ReturnType<typeof createAwsTopicWitScope>
						| undefined = apply(mapGet, topicScopes, [name]);
					if (existing) return existing.host;
					let selected: (typeof entries)[number] | undefined;
					for (let index = 0; index < entries.length; index++) {
						const entry = entries[index];
						if (entry?.name === name && entry.claim.kind === "topic")
							selected = entry;
					}
					if (selected?.claim.kind !== "topic")
						throw new Error("topic binding is unavailable");
					const { scope, memberNames } = createTopicScope(selected);
					for (let index = 0; index < memberNames.length; index++)
						apply(mapSet, topicScopes, [memberNames[index], scope]);
					return scope.host;
				},
				topicsWit() {
					if (!active) throw new Error("topic binding is unavailable");
					allTopicsScope ??= createTopicScope().scope;
					return allTopicsScope.host;
				},
				notify(name: string) {
					const item:
						| {
								kind:
									| "kv"
									| "bucket"
									| "secret"
									| "queue"
									| "notify"
									| "crypto";
								store:
									| AwsKvStore
									| AwsS3Store
									| AwsSecretStore
									| DurableQueue
									| DurableMessaging
									| NotificationPort
									| CryptographyPort;
						  }
						| undefined = apply(mapGet, scoped, [name]);
					if (!active || item?.kind !== "notify")
						throw new Error("notification binding is unavailable");
					return item.store as NotificationPort;
				},
				notifyWit(name: string) {
					if (!active) throw new Error("notification binding is unavailable");
					const existing: NotificationWitHost | undefined = apply(
						mapGet,
						notificationScopes,
						[name],
					);
					if (existing) return existing;
					const item = apply(mapGet, scoped, [name]) as
						| { kind: string; store: NotificationPort }
						| undefined;
					let selected: (typeof entries)[number] | undefined;
					for (let index = 0; index < entries.length; index++) {
						const entry = entries[index];
						if (entry?.name === name && entry.claim.kind === "notify")
							selected = entry;
					}
					if (item?.kind !== "notify" || selected?.claim.kind !== "notify")
						throw new Error("notification binding is unavailable");
					const claim = selected.claim;
					const host = createNotificationWitHost(item.store, {
						maxInFlight: AWS_HTTP_MAX_IN_FLIGHT,
						timeoutMs: AWS_HTTP_DEADLINE_MS,
						verify: () => live(claim),
					});
					apply(mapSet, notificationScopes, [name, host]);
					apply(arrayPush, notificationScopeList, [host]);
					return host;
				},
				crypto(name: string) {
					const item:
						| {
								kind:
									| "kv"
									| "bucket"
									| "secret"
									| "queue"
									| "notify"
									| "crypto";
								store:
									| AwsKvStore
									| AwsS3Store
									| AwsSecretStore
									| DurableQueue
									| DurableMessaging
									| NotificationPort
									| CryptographyPort;
						  }
						| undefined = apply(mapGet, scoped, [name]);
					if (!active || item?.kind !== "crypto")
						throw new Error("cryptography binding is unavailable");
					return item.store as CryptographyPort;
				},
				secret(name: string) {
					const item:
						| {
								kind:
									| "kv"
									| "bucket"
									| "secret"
									| "queue"
									| "notify"
									| "crypto";
								store:
									| AwsKvStore
									| AwsS3Store
									| AwsSecretStore
									| DurableQueue
									| DurableMessaging
									| NotificationPort
									| CryptographyPort;
						  }
						| undefined = apply(mapGet, scoped, [name]);
					if (!active || item?.kind !== "secret")
						throw new Error("secret binding is unavailable");
					return item.store as AwsSecretStore;
				},
			});
			apply(weakSet, contextBindings, [context, resources]);
			inFlight++;
			const pending = (async () => {
				const handler = entrypoint(context);
				if (
					typeof handler !== "function" ||
					types.isProxy(handler) ||
					!verifiedAll()
				)
					throw new Error("handler is unavailable");
				const result = await responseFrom(apply(handler, undefined, [request]));
				return bufferResponseSafely(result.value, request);
			})();
			const work = createBoundaryDeferred<Response>();
			if (
				!observeOrdinaryPromise(
					pending,
					(value) => {
						inFlight--;
						if (validResponse(value)) work.resolve(value);
						else work.reject(new Error("invalid response"));
					},
					() => {
						inFlight--;
						work.reject(new Error("handler failed"));
					},
				)
			) {
				revokeScopes();
				return unavailable();
			}
			const deadline = createBoundaryDeferred<Response>();
			const timer = schedule(
				() => deadline.reject(new Error("deadline")),
				rootKind === "job" ? AWS_JOB_DEADLINE_MS : AWS_HTTP_DEADLINE_MS,
			);
			observeBoundary(
				work.promise,
				() => {},
				() => {},
			);
			try {
				const response = (await raceBoundary(work.promise, deadline.promise))
					.value;
				if (!verifiedAll()) return unavailable();
				return response;
			} catch {
				return unavailable();
			} finally {
				revokeScopes();
				cancelTimer(timer);
			}
		},
	});
}
