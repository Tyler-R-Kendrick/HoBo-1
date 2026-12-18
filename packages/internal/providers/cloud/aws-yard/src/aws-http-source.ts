/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-reflect-apply */
import { types } from "node:util";
import type { DurableMessaging } from "@hobo/core";
import type { CryptographyPort } from "@hobo/core/cryptography";
import type { JobPort } from "@hobo/core/job";
import type { NotificationPort } from "@hobo/core/notification";
import {
	type EngineBinding,
	inspectAtomicDocumentEngine,
} from "@hobo/data-core";
import {
	acceptSynchronousTrue,
	observeUnexpectedSynchronousResult,
} from "@hobo/iac-alchemy/node-runtime-boundary";
import type { BindleForAlchemy } from "@hobo/iac-alchemy-contracts/bindle-contract";
import {
	type DurableQueue,
	inspectAtomicDurableQueue,
} from "@hobo/runtime-core/atomic-durable-queue";
import { inspectAtomicTopicPort } from "@hobo/runtime-core/atomic-topic-port";
import { inspectAwsBatchJobSubmitter } from "./aws-batch-job.js";
import { inspectAwsKmsCryptography } from "./aws-cryptography.js";
import { inspectAwsDynamoDocumentExecutor } from "./aws-document-executor.js";
import { type AwsHttpGraph, captureAwsHttpGraph } from "./aws-http-graph.js";
import {
	type AwsBindleApplication,
	type AwsHttpBindingClaim,
	type AwsHttpEntrypoint,
	createAwsBindleApplication,
} from "./aws-http-runtime.js";
import { type AwsKvStore, inspectAwsDynamoKvStore } from "./aws-kv.js";
import { inspectAwsNotificationPublisher } from "./aws-notification.js";
import {
	inspectAwsQueueAtomicStore,
	inspectAwsTopicAtomicStore,
} from "./aws-queue-atomic-store.js";
import { type AwsS3Store, inspectAwsS3Store } from "./aws-s3.js";
import { type AwsSecretStore, inspectAwsSecretStore } from "./aws-secret.js";

export interface AwsHttpResolvedDependency {
	readonly name: string;
	readonly kind:
		| "kv"
		| "bucket"
		| "secret"
		| "queue"
		| "topic"
		| "notify"
		| "crypto"
		| "data"
		| "job";
	readonly physicalName: string;
	readonly definitionArn?: string;
	readonly busTopics?: readonly string[];
	readonly allow: readonly string[];
}
export interface AwsHttpSource {
	fetch(request: Request): Promise<Response>;
}
interface CapturedSource {
	readonly graph: AwsHttpGraph;
	readonly source: AwsHttpSource;
}
const sources = new WeakMap<object, CapturedSource>();
const weakGet = WeakMap.prototype.get;
const weakSet = WeakMap.prototype.set;
const apply = Reflect.apply;
const arraySome = Array.prototype.some;
const descriptor = Object.getOwnPropertyDescriptor;
const own = Object.hasOwn;
const freeze = Object.freeze;
const arrayPush = Array.prototype.push;
const define = Object.defineProperty;
const NativeResponse = Response;
const responseStatus = descriptor(NativeResponse.prototype, "status")?.get;
const fallback = new NativeResponse(null, { status: 503 });
define(fallback, "then", { value: undefined });
freeze(fallback);
const unavailable = () => {
	try {
		const response = new NativeResponse(null, { status: 503 });
		if (!responseStatus || apply(responseStatus, response, []) !== 503)
			return fallback;
		define(response, "then", { value: undefined });
		return response;
	} catch {
		return fallback;
	}
};

export interface AwsHttpSourceOptions<Requirements> {
	readonly bindle: BindleForAlchemy<AwsHttpEntrypoint, Requirements>;
	readonly applicationName: string;
	readonly environment: Readonly<Record<string, string | undefined>>;
	readonly resolveStores: (
		bindings: readonly AwsHttpResolvedDependency[],
	) => Readonly<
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
}
export function defineAwsHttpSource<Requirements>(
	options: AwsHttpSourceOptions<Requirements>,
): AwsHttpSource {
	return defineAwsApplicationSource(options, "http");
}
export function defineAwsJobRuntimeSource<Requirements>(
	options: AwsHttpSourceOptions<Requirements>,
): AwsHttpSource {
	return defineAwsApplicationSource(options, "job");
}
function defineAwsApplicationSource<Requirements>(
	options: AwsHttpSourceOptions<Requirements>,
	rootKind: "http" | "job",
): AwsHttpSource {
	if (
		!options ||
		typeof options !== "object" ||
		types.isProxy(options) ||
		Reflect.ownKeys(options).length !== 5 ||
		apply(
			arraySome,
			[
				"bindle",
				"applicationName",
				"environment",
				"resolveStores",
				"verifyBinding",
			],
			[
				(key: string) => {
					const field = descriptor(options, key);
					return !field || !own(field, "value") || !field.enumerable;
				},
			],
		) ||
		!options.environment ||
		typeof options.environment !== "object" ||
		types.isProxy(options.environment) ||
		Array.isArray(options.environment) ||
		typeof options.resolveStores !== "function" ||
		types.isProxy(options.resolveStores) ||
		typeof options.verifyBinding !== "function" ||
		types.isProxy(options.verifyBinding)
	)
		throw new Error("invalid AWS HTTP source options");
	const { bindle, applicationName, environment, resolveStores, verifyBinding } =
		options;
	const graph = captureAwsHttpGraph(bindle, applicationName, rootKind);
	let application: AwsBindleApplication | undefined;
	let resolved: readonly AwsHttpResolvedDependency[] | undefined;
	const readNames = (): readonly AwsHttpResolvedDependency[] => {
		const result: AwsHttpResolvedDependency[] = [];
		for (let index = 0; index < graph.bindings.length; index++) {
			const binding = graph.bindings[index];
			if (!binding) throw new Error("AWS resource binding is unavailable");
			const field = descriptor(environment, binding.environment);
			const physicalName =
				field && own(field, "value") ? field.value : undefined;
			if (
				typeof physicalName !== "string" ||
				physicalName.length === 0 ||
				physicalName.length > 1024 ||
				/[\p{Cc}]/u.test(physicalName)
			)
				throw new Error("AWS resource environment is unavailable");
			let definitionArn: string | undefined;
			if (binding.kind === "job") {
				if (!binding.definitionEnvironment)
					throw new Error("AWS job definition is unavailable");
				const definition = descriptor(
					environment,
					binding.definitionEnvironment,
				);
				definitionArn =
					definition && own(definition, "value") ? definition.value : undefined;
				if (
					typeof definitionArn !== "string" ||
					definitionArn.length === 0 ||
					definitionArn.length > 1024 ||
					/[\p{Cc}]/u.test(definitionArn)
				)
					throw new Error("AWS job definition is unavailable");
			}
			const resolved: AwsHttpResolvedDependency & {
				definitionArn?: string;
				busTopics?: readonly string[];
			} = {
				name: binding.name,
				kind: binding.kind,
				physicalName,
				allow: binding.allow,
			};
			if (definitionArn !== undefined) resolved.definitionArn = definitionArn;
			if (binding.busTopics !== undefined)
				resolved.busTopics = binding.busTopics;
			apply(arrayPush, result, [freeze(resolved)]);
		}
		for (let left = 0; left < result.length; left++) {
			const first = result[left];
			if (!first?.busTopics) continue;
			for (let right = left + 1; right < result.length; right++) {
				const second = result[right];
				if (
					second?.busTopics &&
					JSON.stringify(first.busTopics) ===
						JSON.stringify(second.busTopics) &&
					first.physicalName !== second.physicalName
				)
					throw new Error("AWS topic bus tables must match");
			}
		}
		return freeze(result);
	};
	const namesUnchanged = (expected: readonly AwsHttpResolvedDependency[]) => {
		const current = readNames();
		if (current.length !== expected.length) return false;
		for (let index = 0; index < current.length; index++)
			if (
				current[index]?.physicalName !== expected[index]?.physicalName ||
				current[index]?.definitionArn !== expected[index]?.definitionArn
			)
				return false;
		return true;
	};
	const source: AwsHttpSource = Object.freeze({
		async fetch(request: Request): Promise<Response> {
			try {
				const current = readNames();
				if (resolved) {
					for (let i = 0; i < current.length; i++)
						if (
							current[i]?.physicalName !== resolved[i]?.physicalName ||
							current[i]?.definitionArn !== resolved[i]?.definitionArn
						)
							return unavailable();
				} else {
					const stores = resolveStores(current);
					if (
						!stores ||
						typeof stores !== "object" ||
						types.isProxy(stores) ||
						types.isPromise(stores) ||
						Array.isArray(stores) ||
						Reflect.ownKeys(stores).length !== current.length
					) {
						observeUnexpectedSynchronousResult(stores);
						return unavailable();
					}
					for (let index = 0; index < current.length; index++) {
						const binding = current[index];
						if (!binding) return unavailable();
						const field = descriptor(stores, binding.name);
						if (!field || !own(field, "value") || !field.enumerable)
							return unavailable();
						const queue =
							binding.kind === "queue"
								? inspectAtomicDurableQueue(field.value)
								: undefined;
						const topic =
							binding.kind === "topic"
								? inspectAtomicTopicPort(field.value)
								: undefined;
						const document =
							binding.kind === "data"
								? inspectAtomicDocumentEngine(field.value)
								: undefined;
						const grant =
							binding.kind === "data"
								? document
									? inspectAwsDynamoDocumentExecutor(document.executor)
									: undefined
								: binding.kind === "queue"
									? queue
										? inspectAwsQueueAtomicStore(queue.store)
										: undefined
									: binding.kind === "topic"
										? topic
											? inspectAwsTopicAtomicStore(topic.store)
											: undefined
										: binding.kind === "kv"
											? inspectAwsDynamoKvStore(field.value)
											: binding.kind === "bucket"
												? inspectAwsS3Store(field.value)
												: binding.kind === "job"
													? inspectAwsBatchJobSubmitter(field.value)
													: binding.kind === "notify"
														? inspectAwsNotificationPublisher(field.value)
														: binding.kind === "crypto"
															? inspectAwsKmsCryptography(field.value)
															: inspectAwsSecretStore(field.value);
						if (
							!grant ||
							(binding.kind === "kv" ||
							binding.kind === "queue" ||
							binding.kind === "topic" ||
							binding.kind === "data"
								? !("tableName" in grant) ||
									`arn:${grant.partition}:dynamodb:${grant.region}:${grant.accountId}:table/${grant.tableName}` !==
										binding.physicalName
								: binding.kind === "bucket"
									? !("bucketName" in grant) ||
										grant.bucketName !== binding.physicalName
									: binding.kind === "job"
										? !("queueName" in grant) ||
											`arn:${grant.partition}:batch:${grant.region}:${grant.accountId}:job-queue/${grant.queueName}` !==
												binding.physicalName ||
											`arn:${grant.partition}:batch:${grant.region}:${grant.accountId}:job-definition/${grant.definitionName}:${grant.definitionRevision}` !==
												binding.definitionArn
										: binding.kind === "notify"
											? !("topicName" in grant) ||
												`arn:${grant.partition}:sns:${grant.region}:${grant.accountId}:${grant.topicName}` !==
													binding.physicalName
											: binding.kind === "crypto"
												? !("keyId" in grant) ||
													`arn:${grant.partition}:kms:${grant.region}:${grant.accountId}:key/${grant.keyId}` !==
														binding.physicalName
												: !("secretArn" in grant) ||
													grant.secretArn !== binding.physicalName)
						)
							return unavailable();
					}
					const candidate = createAwsBindleApplication(
						{
							bindle: graph.bindle,
							applicationName,
							stores,
							verifyBinding: (claim) => {
								try {
									return (
										namesUnchanged(current) &&
										acceptSynchronousTrue(verifyBinding(claim)) &&
										namesUnchanged(current)
									);
								} catch {
									return false;
								}
							},
						},
						rootKind,
					);
					const after = readNames();
					for (let i = 0; i < current.length; i++)
						if (
							current[i]?.physicalName !== after[i]?.physicalName ||
							current[i]?.definitionArn !== after[i]?.definitionArn
						)
							return unavailable();
					application = candidate;
					resolved = current;
				}
				if (!application || !resolved) return unavailable();
				const response = await application.fetch(request);
				const afterResponse = readNames();
				for (let i = 0; i < afterResponse.length; i++)
					if (
						afterResponse[i]?.physicalName !== resolved[i]?.physicalName ||
						afterResponse[i]?.definitionArn !== resolved[i]?.definitionArn
					)
						return unavailable();
				return response;
			} catch {
				return unavailable();
			}
		},
	});
	apply(weakSet, sources, [source, Object.freeze({ source, graph })]);
	return source;
}

export function inspectAwsHttpSource(
	source: unknown,
): CapturedSource | undefined {
	if (!source || typeof source !== "object" || types.isProxy(source))
		return undefined;
	return apply(weakGet, sources, [source]);
}
