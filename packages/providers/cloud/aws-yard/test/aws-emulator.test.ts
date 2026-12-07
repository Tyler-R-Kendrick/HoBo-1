import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Api, ApiProvider } from "@alchemy.run/aws/ApiGatewayV2";
import { UserPool, UserPoolProvider } from "@alchemy.run/aws/Cognito";
import * as Credentials from "@alchemy.run/aws/Credentials";
import { Table, TableProvider } from "@alchemy.run/aws/DynamoDB";
import * as Endpoint from "@alchemy.run/aws/Endpoint";
import { AWSEnvironment } from "@alchemy.run/aws/Environment";
import { Key, KeyProvider } from "@alchemy.run/aws/KMS";
import { WebFunction } from "@alchemy.run/aws/Lambda";
import { Bucket, BucketProvider } from "@alchemy.run/aws/S3";
import { Secret, SecretProvider } from "@alchemy.run/aws/SecretsManager";
import { Topic, TopicProvider } from "@alchemy.run/aws/SNS";
import { Queue, QueueProvider } from "@alchemy.run/aws/SQS";
import * as KMS from "@distilled.cloud/aws/kms";
import * as AwsRetry from "@distilled.cloud/aws/Retry";
import * as SecretsManager from "@distilled.cloud/aws/secrets-manager";
import * as SNS from "@distilled.cloud/aws/sns";
import * as SQS from "@distilled.cloud/aws/sqs";
import { NodeHttpClient } from "@effect/platform-node";
import { awsPlugin, getAwsStore } from "@emulators/aws";
import { createServer } from "@emulators/core";
import { durableMessagingOperation } from "@hobo/core";
import {
	createAtomicDocumentEngine,
	createBindleDocumentRecordScope,
	deleteMutation,
	encodeRecordKey,
	parseCanonicalRecord,
	parseDatasetSchema,
	upsertMutation,
} from "@hobo/data-core";
import { mapBindleToAlchemy } from "@hobo/iac-alchemy";
import { createAtomicDurableQueue } from "@hobo/runtime-core/atomic-durable-queue";
import { createAtomicDurableTopicJournalStore } from "@hobo/runtime-core/atomic-topic-journal";
import { createAtomicTopicPort } from "@hobo/runtime-core/atomic-topic-port";
import {
	createBindleTopicWitHost,
	createDurableMessagingLifecycle,
	createDurableMessagingLimitsGrant,
} from "@hobo/runtime-core/durable-messaging-host";
import { runDurableTopicJournalWithStore } from "@hobo/runtime-core/durable-topic-journal";
import { reduceDurableTopic } from "@hobo/runtime-core/durable-topic-reducer";
import { AlchemyContext } from "alchemy/AlchemyContext";
import * as Provider from "alchemy/Provider";
import { noopSession } from "alchemy/Report";
import { ResourceContext } from "alchemy/ResourceContext";
import { Stack } from "alchemy/Stack";
import { StackContext } from "alchemy/StackContext";
import { Stage } from "alchemy/Stage";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { describe, expect, it } from "vitest";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import { sessionReplay } from "../../../../core/bindles/src/session-replay.js";
import type { BindleRuntimeContext } from "../../../../core/bindles/src/types.js";
import { createDurableQueueWitHost } from "../../../../runtime/core/src/durable-queue-host.js";
import { awsBindleMappers } from "../src/aws.js";
import { createAwsKmsCryptography } from "../src/aws-cryptography.js";
import {
	awsKmsCryptographyMappers,
	withAwsKmsCryptography,
} from "../src/aws-cryptography-mapper.js";
import { createAwsDynamoDocumentExecutor } from "../src/aws-document-executor.js";
import {
	awsDynamoDocumentTableMappers,
	withAwsDynamoDocumentTable,
} from "../src/aws-document-mapper.js";
import { awsHttpBindleMappers } from "../src/aws-http-mapper.js";
import {
	awsHttpBindings,
	createAwsBindleApplication,
} from "../src/aws-http-runtime.js";
import { startAwsHttpServer } from "../src/aws-http-server.js";
import { defineAwsHttpSource } from "../src/aws-http-source.js";
import { createAwsDynamoKvStore } from "../src/aws-kv.js";
import {
	awsDynamoKvBindleMappers,
	withAwsDynamoKv,
} from "../src/aws-kv-mapper.js";
import { createAwsKvWitHost } from "../src/aws-kv-wit.js";
import { createAwsNotificationPublisher } from "../src/aws-notification.js";
import {
	awsSnsNotificationMappers,
	withAwsSnsNotification,
} from "../src/aws-notification-mapper.js";
import {
	createAwsQueueAtomicStore,
	createAwsTopicAtomicStore,
} from "../src/aws-queue-atomic-store.js";
import {
	awsDynamoDurableQueueMappers,
	withAwsDynamoDurableQueue,
} from "../src/aws-queue-mapper.js";
import { createAwsS3Store } from "../src/aws-s3.js";
import { awsS3BindleMappers, withAwsS3 } from "../src/aws-s3-mapper.js";
import { createAwsS3WitHost } from "../src/aws-s3-wit.js";
import {
	type AwsSecretStore,
	createAwsSecretStore,
} from "../src/aws-secret.js";
import {
	awsVersionedSecretBindleMappers,
	withAwsVersionedSecret,
} from "../src/aws-secret-mapper.js";
import {
	awsDynamoDurableTopicBusMappers,
	withAwsDynamoDurableTopicBus,
} from "../src/aws-topic-bus-mapper.js";
import {
	awsDynamoDurableTopicMappers,
	withAwsDynamoDurableTopic,
} from "../src/aws-topic-mapper.js";

interface TopicJournalRequest {
	readonly operation: Readonly<Record<string, never>>;
	readonly topic: string;
	readonly message?: {
		readonly id: string;
		readonly subject: string;
		readonly payload: string;
		readonly attributes: readonly never[];
	};
}

const credentials = {
	accessKeyId: Redacted.make("local"),
	secretAccessKey: Redacted.make("local"),
};

async function mappedResources(
	nativeKv = false,
	nativeS3 = false,
	readOnly = false,
	nativeNotify = false,
	queueName = "jobs",
) {
	const definition = bindle("shop", (b) => ({
		objects: nativeS3
			? readOnly
				? b.bucket().allow("read")
				: b.bucket().allow("read", "write", "delete")
			: b.bucket(),
		sessions: nativeKv
			? readOnly
				? b.kv().allow("get")
				: b.kv().allow("get", "set", "delete")
			: b.kv(),
		[queueName]: b.queue(),
		events: b.topic(),
		alerts: nativeNotify ? b.notify().allow("send") : b.notify(),
	}));
	const kvSelected = nativeKv
		? withAwsDynamoKv(definition, { sessions: true })
		: definition;
	const storageSelected = nativeS3
		? withAwsS3(kvSelected, { objects: true })
		: kvSelected;
	const selected = nativeNotify
		? withAwsSnsNotification(storageSelected, { alerts: true })
		: storageSelected;
	const baseMappers = nativeKv
		? awsDynamoKvBindleMappers()
		: awsBindleMappers();
	const storageMappers = nativeS3
		? awsS3BindleMappers(baseMappers)
		: baseMappers;
	const mappers = nativeNotify
		? awsSnsNotificationMappers(storageMappers)
		: storageMappers;
	// SAFETY: resource declaration only registers constructors; no AWS provider runs at this point.
	const mapped = await Effect.runPromise(
		mapBindleToAlchemy(selected, mappers, {
			assessRequirements: () => ({ status: "supported" as const }),
		}).pipe(
			Effect.provideService(StackContext, {
				name: "shop",
				stage: "test",
				resources: {},
				bindings: {},
				actions: {},
			}),
		) as Effect.Effect<import("@hobo/iac-alchemy").AlchemyBindleMapping>,
	);
	const bucket = mapped.primary.objects;
	if (!bucket || bucket.Type !== Bucket.Type)
		throw new Error("bucket mapping missing");
	const queue = mapped.primary[queueName];
	if (!queue || queue.Type !== Queue.Type)
		throw new Error("queue mapping missing");
	const topic = mapped.primary.events;
	if (!topic || topic.Type !== Topic.Type)
		throw new Error("topic mapping missing");
	const alerts = mapped.primary.alerts;
	if (!alerts || alerts.Type !== Topic.Type)
		throw new Error("notification mapping missing");
	const table = mapped.primary.sessions;
	if (!table || table.Type !== Table.Type)
		throw new Error("key-value table mapping missing");
	return { bucket, queue, topic, alerts, table };
}

async function mappedDurableQueue() {
	const original = bindle("queue-app", (b) => ({
		jobs: b.queue().allow("enqueue", "dequeue"),
	}));
	const selected = withAwsDynamoDurableQueue(original, { jobs: true });
	const mapped = await Effect.runPromise(
		mapBindleToAlchemy(selected, awsDynamoDurableQueueMappers(), {
			assessRequirements: () => ({ status: "supported" }),
		}).pipe(
			Effect.provideService(StackContext, {
				name: "shop",
				stage: "test",
				resources: {},
				bindings: {},
				actions: {},
			}),
		) as Effect.Effect<import("@hobo/iac-alchemy").AlchemyBindleMapping>,
	);
	const table = mapped.primary.jobs;
	if (!table || table.Type !== Table.Type)
		throw Error("queue table mapping missing");
	return { table };
}

async function mappedDurableTopic() {
	const original = bindle("topic-app", (b) => ({ events: b.topic() }));
	const selected = withAwsDynamoDurableTopic(original, { events: true });
	const mapped = await Effect.runPromise(
		mapBindleToAlchemy(selected, awsDynamoDurableTopicMappers(), {
			assessRequirements: () => ({ status: "supported" as const }),
		}).pipe(
			Effect.provideService(StackContext, {
				name: "topic-app",
				stage: "test",
				resources: {},
				bindings: {},
				actions: {},
			}),
		) as Effect.Effect<import("@hobo/iac-alchemy").AlchemyBindleMapping>,
	);
	const table = mapped.primary.events;
	if (!table || table.Type !== Table.Type)
		throw Error("topic table mapping missing");
	return { table };
}

async function mappedCrypto() {
	const definition = bindle("shop", (b) => ({
		key: b.crypto().allow("encrypt", "decrypt"),
	}));
	const mapped = await Effect.runPromise(
		mapBindleToAlchemy(
			withAwsKmsCryptography(definition, { key: true }),
			awsKmsCryptographyMappers(),
			{
				assessRequirements: () => ({ status: "supported" }),
			},
		).pipe(
			Effect.provideService(StackContext, {
				name: "shop",
				stage: "test",
				resources: {},
				bindings: {},
				actions: {},
			}),
		) as Effect.Effect<import("@hobo/iac-alchemy").AlchemyBindleMapping>,
	);
	const key = mapped.primary.key;
	if (!key || key.Type !== Key.Type) throw Error("crypto key mapping missing");
	return { key };
}

function environment(
	endpoint: string,
	kind: "bucket" | "queue" | "topic" | "kv" | "secret" = "bucket",
	instanceId = "12345678901234567890123456789012",
) {
	return Layer.mergeAll(
		Endpoint.of(endpoint),
		Credentials.fromCredentials(credentials, "us-east-1"),
		Layer.succeed(
			AWSEnvironment,
			Effect.succeed({
				accountId: "000000000000",
				region: "us-east-1",
				credentials: Effect.succeed({
					...credentials,
					region: "us-east-1",
					sessionToken: undefined,
				}),
			}),
		),
		Layer.succeed(Stack, {
			name: "shop",
			stage: "test",
			resources: {},
			bindings: {},
			actions: {},
		}),
		Layer.succeed(Stage, "test"),
		Layer.succeed(ResourceContext, {
			logicalId:
				kind === "bucket"
					? "objects"
					: kind === "queue"
						? "jobs"
						: kind === "topic"
							? "events"
							: kind === "secret"
								? "credentials"
								: "sessions",
			fqn:
				kind === "bucket"
					? "objects"
					: kind === "queue"
						? "jobs"
						: kind === "topic"
							? "events"
							: kind === "secret"
								? "credentials"
								: "sessions",
			instanceId,
			type:
				kind === "bucket"
					? Bucket.Type
					: kind === "queue"
						? Queue.Type
						: kind === "topic"
							? Topic.Type
							: kind === "secret"
								? Secret.Type
								: Table.Type,
		}),
	);
}

async function precreate(
	bucket: Awaited<ReturnType<typeof mappedResources>>["bucket"],
	layer: Layer.Layer<never, never, never>,
) {
	// SAFETY: the fixture supplies all services used by the selected provider lifecycle operation.
	return Effect.runPromise(
		Effect.gen(function* () {
			const provider = yield* Provider.Provider<Bucket>(Bucket.Type);
			if (!provider.precreate)
				throw new Error("bucket provider has no precreate");
			return yield* provider.precreate({
				id: bucket.LogicalId,
				fqn: bucket.FQN,
				instanceId: "12345678901234567890123456789012",
				session: noopSession,
				bindings: [],
				news: bucket.Props,
			});
		}).pipe(
			Effect.provide(BucketProvider()),
			Effect.provide(layer),
		) as Effect.Effect<Bucket["Attributes"], Provider.ProviderError, never>,
	);
}

async function precreateQueue(
	queue: Awaited<ReturnType<typeof mappedResources>>["queue"],
	layer: Layer.Layer<never, never, never>,
) {
	// SAFETY: the fixture supplies all services used by the selected provider lifecycle operation.
	return Effect.runPromise(
		Effect.gen(function* () {
			const provider = yield* Provider.Provider<Queue>(Queue.Type);
			if (!provider.precreate)
				throw new Error("queue provider has no precreate");
			return yield* provider.precreate({
				id: queue.LogicalId,
				fqn: queue.FQN,
				instanceId: "12345678901234567890123456789012",
				session: noopSession,
				bindings: [],
				news: queue.Props,
			});
		}).pipe(
			Effect.provide(QueueProvider()),
			Effect.provide(layer),
		) as Effect.Effect<Queue["Attributes"], Provider.ProviderError, never>,
	);
}

async function reconcileTopic(
	topic: Awaited<ReturnType<typeof mappedResources>>["topic"],
	layer: Layer.Layer<never, never, never>,
) {
	// SAFETY: the fixture supplies all services used by the selected provider lifecycle operation.
	return Effect.runPromise(
		Effect.gen(function* () {
			const provider = yield* Provider.Provider<Topic>(Topic.Type);
			return yield* provider.reconcile({
				id: topic.LogicalId,
				fqn: topic.FQN,
				instanceId: "12345678901234567890123456789012",
				session: noopSession,
				bindings: [],
				news: topic.Props,
				olds: undefined,
				output: undefined,
			});
		}).pipe(
			Effect.provide(TopicProvider()),
			Effect.provide(layer),
		) as Effect.Effect<Topic["Attributes"], Provider.ProviderError, never>,
	);
}

async function reconcileTable(
	table: Awaited<ReturnType<typeof mappedResources>>["table"],
	layer: Layer.Layer<never, never, never>,
) {
	// SAFETY: the fixture supplies all services used by the selected provider lifecycle operation.
	return Effect.runPromise(
		Effect.gen(function* () {
			const provider = yield* Provider.Provider<Table>(Table.Type);
			return yield* provider.reconcile({
				id: table.LogicalId,
				fqn: table.FQN,
				instanceId: "12345678901234567890123456789012",
				session: noopSession,
				bindings: [],
				news: table.Props,
				olds: undefined,
				output: undefined,
			});
		}).pipe(
			Effect.provide(TableProvider()),
			Effect.provide(layer),
		) as Effect.Effect<Table["Attributes"], Provider.ProviderError, never>,
	);
}

describe("mapped Alchemy AWS resources in emulators", () => {
	it("precreates the mapped S3 bucket through Vercel Labs AWS emulator", async () => {
		const { app, store } = createServer(awsPlugin, {
			baseUrl: "http://localhost:4566",
		});
		const layer = Layer.mergeAll(
			environment("http://localhost:4566"),
			FetchHttpClient.layer,
			Layer.succeed(FetchHttpClient.Fetch, (url, init) =>
				app.fetch(new Request(url, init)),
			),
		);
		const { bucket } = await mappedResources(false, true);
		const first = await precreate(bucket, layer);
		const second = await precreate(bucket, layer);
		expect(second.bucketName).toBe(first.bucketName);
		expect(
			getAwsStore(store)
				.s3Buckets.all()
				.map((entry) => entry.bucket_name),
		).toEqual([first.bucketName]);
		const objectStore = createAwsS3Store({
			grant: {
				bucketName: first.bucketName,
				accountId: "000000000000",
				region: "us-east-1",
				resourceEpoch: `sha256:${"a".repeat(64)}`,
				grantEpoch: `sha256:${"b".repeat(64)}`,
				allow: ["read", "write", "delete"],
			},
			verify: () => true,
			layer,
		});
		const body = new Uint8Array([0, 255, 7]);
		const digest = `sha256:${createHash("sha256").update(body).digest("hex")}`;
		const object = {
			name: "object",
			contentType: "application/octet-stream",
			digest,
			size: body.length,
			body,
		};
		await objectStore.write(object);
		expect(await objectStore.read(object.name)).toEqual(object);
		await objectStore.delete(object.name);
		expect(await objectStore.read(object.name)).toBeUndefined();
		const wit = createAwsS3WitHost(objectStore);
		expect(await wit.write({ ...object, size: BigInt(object.size) })).toEqual({
			tag: "ok",
		});
		expect(await wit.read(object.name)).toEqual({
			tag: "ok",
			val: { ...object, size: BigInt(object.size) },
		});
		expect(
			await wit.write({
				...object,
				size: BigInt(object.size),
				digest: `sha256:${"0".repeat(64)}`,
			}),
		).toEqual({ tag: "denied", val: "invalid-argument" });
		expect(await wit.delete(object.name)).toEqual({ tag: "ok" });
	});

	it("maps a web app and bucket and routes its bound operations through Vercel Labs AWS emulator", async () => {
		const { app } = createServer(awsPlugin, {
			baseUrl: "http://localhost:4566",
		});
		const layer = Layer.mergeAll(
			environment("http://localhost:4566"),
			FetchHttpClient.layer,
			Layer.succeed(FetchHttpClient.Fetch, (url, init) =>
				app.fetch(new Request(url, init)),
			),
		);
		const body = new Uint8Array([0, 255, 7]);
		const object = {
			name: "object",
			contentType: "application/octet-stream",
			digest: `sha256:${createHash("sha256").update(body).digest("hex")}`,
			size: body.length,
			body,
		};
		let calls = 0;
		const definition = bindle("shop", (b) => {
			const objects = b.bucket().allow("read", "write", "delete");
			return {
				objects,
				web: b
					.web((context) => async (request: Request) => {
						calls++;
						const bucket = awsHttpBindings(context).bucket("objects");
						if (request.method === "PUT") {
							await bucket.write(object);
							return new Response(null, { status: 204 });
						}
						if (request.method === "DELETE") {
							await bucket.delete(object.name);
							return new Response(null, { status: 204 });
						}
						return Response.json([
							...((await bucket.read(object.name))?.body ?? []),
						]);
					})
					.with(sessionReplay({ enabled: false }))
					.dependsOn(objects),
			};
		});
		const selected = withAwsS3(definition, { objects: true });
		const initial = await mappedResources(false, true);
		const provisioned = await precreate(initial.bucket, layer);
		const store = createAwsS3Store({
			grant: {
				bucketName: provisioned.bucketName,
				accountId: "000000000000",
				region: "us-east-1",
				resourceEpoch: `sha256:${"a".repeat(64)}`,
				grantEpoch: `sha256:${"b".repeat(64)}`,
				allow: ["read", "write", "delete"],
			},
			verify: () => true,
			layer,
		});
		let authorized = true;
		const source = defineAwsHttpSource({
			bindle: selected,
			applicationName: "web",
			environment: { HOBO_RESOURCE_0: provisioned.bucketName },
			resolveStores: () => ({ objects: store }),
			verifyBinding: () => authorized,
		});
		const mappers = awsHttpBindleMappers(
			{
				source,
				main: fileURLToPath(import.meta.url),
				authType: "IamAuth",
				maxEnvironments: 2,
				rateLimit: 100,
				sourceFence: {
					sourceDigest: `sha256:${"a".repeat(64)}`,
					environmentDigest: `sha256:${"b".repeat(64)}`,
					proofRef: "host:test",
					verify: () => true,
				},
				verifySource: () => true,
			},
			awsS3BindleMappers(),
		);
		const mapped = await Effect.runPromise(
			mapBindleToAlchemy(selected, mappers, {
				assessRequirements: () => ({ status: "supported" as const }),
			}).pipe(
				Effect.provideService(StackContext, {
					name: "shop",
					stage: "test",
					resources: {},
					bindings: {},
					actions: {},
				}),
				Effect.provideService(Stage, "test"),
				Effect.provideService(AlchemyContext, {
					dotAlchemy: "/tmp",
					dev: false,
					adopt: false,
				}),
			) as Effect.Effect<import("@hobo/iac-alchemy").AlchemyBindleMapping>,
		);
		expect(mapped.primary.web?.Type).toBe(WebFunction.Type);
		const bucket = mapped.primary.objects;
		if (!bucket || bucket.Type !== Bucket.Type)
			throw new Error("bucket mapping missing");
		expect((await precreate(bucket, layer)).bucketName).toBe(
			provisioned.bucketName,
		);
		const runtime = source;
		expect(
			(await runtime.fetch(new Request("https://app.test/", { method: "PUT" })))
				.status,
		).toBe(204);
		expect(
			await (await runtime.fetch(new Request("https://app.test/"))).json(),
		).toEqual([0, 255, 7]);
		authorized = false;
		expect(
			(
				await runtime.fetch(
					new Request("https://app.test/", { method: "DELETE" }),
				)
			).status,
		).toBe(503);
		expect(calls).toBe(2);
		authorized = true;
		expect(
			await (await runtime.fetch(new Request("https://app.test/"))).json(),
		).toEqual([0, 255, 7]);
		expect(
			(
				await runtime.fetch(
					new Request("https://app.test/", { method: "DELETE" }),
				)
			).status,
		).toBe(204);
		expect(await store.read(object.name)).toBeUndefined();
	}, 30_000);

	it("reports the unsupported queue tag check after the emulator creates the queue", async () => {
		const { app, store } = createServer(awsPlugin, {
			baseUrl: "http://localhost:4566",
		});
		const layer = Layer.mergeAll(
			environment("http://localhost:4566/sqs", "queue"),
			FetchHttpClient.layer,
			Layer.succeed(FetchHttpClient.Fetch, (url, init) =>
				app.fetch(new Request(url, init)),
			),
		);
		const { queue } = await mappedResources();
		await expect(precreateQueue(queue, layer)).rejects.toMatchObject({
			_tag: "UnknownAwsError",
			operation: "ListQueueTags",
		});
		expect(
			getAwsStore(store)
				.sqsQueues.all()
				.map((entry) => entry.queue_name),
		).toEqual(["shop-jobs-test-ci2fm6eqci2fm6eq"]);
	});

	const official = process.env.HOBO_ALCHEMY_AWS_EMULATOR === "1" ? it : it.skip;
	const moto = process.env.HOBO_ALCHEMY_KMS_EMULATOR ? it : it.skip;
	official(
		"reconciles an explicitly mapped document table in the official AWS Emulator",
		async () => {
			const endpoint = new URL(process.env.HOBO_ALCHEMY_AWS_ENDPOINT ?? "");
			if (
				endpoint.protocol !== "https:" ||
				!["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname)
			)
				throw new Error("AWS Emulator endpoint must be HTTPS loopback");
			const caPath = process.env.HOBO_ALCHEMY_AWS_CA;
			if (!caPath) throw new Error("AWS Emulator CA is required");
			const layer = Layer.mergeAll(
				environment(endpoint.origin, "kv"),
				NodeHttpClient.layerUndiciOptions({
					connect: { ca: await readFile(caPath), servername: "localhost" },
				}),
			);
			const definition = bindle("shop", (b) => ({
				records: b.data().allow("read", "write"),
			}));
			const mapped = await Effect.runPromise(
				mapBindleToAlchemy(
					withAwsDynamoDocumentTable(definition, { records: true }),
					awsDynamoDocumentTableMappers(),
					{ assessRequirements: () => ({ status: "supported" as const }) },
				).pipe(
					Effect.provideService(StackContext, {
						name: "shop",
						stage: "test",
						resources: {},
						bindings: {},
						actions: {},
					}),
				) as Effect.Effect<import("@hobo/iac-alchemy").AlchemyBindleMapping>,
			);
			const table = mapped.primary.records;
			if (!table || table.Type !== Table.Type)
				throw new Error("document table mapping missing");
			const first = await reconcileTable(table, layer);
			const second = await reconcileTable(table, layer);
			expect(first.tableArn).toBe(
				`arn:aws:dynamodb:us-east-1:000000000000:table/${first.tableName}`,
			);
			expect(second.tableArn).toBe(first.tableArn);
			expect(first.partitionKey).toBe("pk");
			expect(first.billingMode).toBe("PAY_PER_REQUEST");
			const executor = createAwsDynamoDocumentExecutor({
				grant: {
					tableName: first.tableName,
					accountId: "000000000000",
					partition: "aws",
					region: "us-east-1",
					resourceEpoch: `sha256:${"a".repeat(64)}`,
					grantEpoch: `sha256:${"b".repeat(64)}`,
					allow: ["get", "set", "delete"],
				},
				verify: () => true,
				layer,
			});
			const engine = createAtomicDocumentEngine(executor);
			const dataset = `orders_${randomUUID().replaceAll("-", "")}`;
			const schema = parseDatasetSchema({
				name: dataset,
				version: 1,
				fields: [
					{ name: "id", type: "string", nullable: false },
					{ name: "qty", type: "int64", nullable: false },
				],
				keyFields: ["id"],
				open: false,
			});
			expect(await engine.datasets.ensureDataset(schema)).toEqual({
				dataset,
				created: true,
			});
			expect(await engine.datasets.ensureDataset(schema)).toEqual({
				dataset,
				created: false,
			});
			const firstRecord = parseCanonicalRecord(schema, { id: "one", qty: "1" });
			const secondRecord = parseCanonicalRecord(schema, {
				id: "two",
				qty: "2",
			});
			const firstKey = encodeRecordKey(schema, firstRecord);
			const secondKey = encodeRecordKey(schema, secondRecord);
			const app = bindle("shop", (b) => {
				const records = b.data().allow("read", "write");
				return { records, web: b.web().dependsOn(records) };
			});
			const scoped = createBindleDocumentRecordScope(
				{
					bindleName: app.name,
					applicationName: "web",
					resources: app.resources,
					edges: app.edges,
				},
				"records",
				engine.records,
				(claim) =>
					claim.bindleName === "shop" &&
					claim.port === engine.records &&
					claim.request.dataset === dataset &&
					claim.request.keys.every((entry) => entry.tenant === "tenant-a"),
			);
			expect(
				await scoped.records.write({
					dataset,
					mutations: [
						upsertMutation("tenant-a", firstKey, firstRecord),
						upsertMutation("tenant-a", secondKey, secondRecord),
					],
				}),
			).toEqual({ applied: 2 });
			expect(
				await scoped.records.read({
					dataset,
					tenant: "tenant-a",
					key: firstKey,
				}),
			).toEqual(firstRecord);
			await expect(
				scoped.records.read({
					dataset,
					tenant: "tenant-b",
					key: firstKey,
				}),
			).rejects.toThrow("document record access denied");
			await scoped.records.write({
				dataset,
				mutations: [deleteMutation("tenant-a", firstKey)],
			});
			expect(
				await scoped.records.read({
					dataset,
					tenant: "tenant-a",
					key: firstKey,
				}),
			).toBeUndefined();
			expect(
				await scoped.records.read({
					dataset,
					tenant: "tenant-a",
					key: secondKey,
				}),
			).toEqual(secondRecord);
			scoped.revoke();
			await expect(
				scoped.records.read({ dataset, tenant: "tenant-a", key: secondKey }),
			).rejects.toThrow("document record access denied");
			const httpDefinition = bindle("shop", (b) => {
				const records = b.data().allow("read", "write");
				return {
					records,
					web: b
						.web((context) => async () => {
							const port = awsHttpBindings(context).data("records");
							await port.write({
								dataset,
								mutations: [upsertMutation("tenant-a", firstKey, firstRecord)],
							});
							const record = await port.read({
								dataset,
								tenant: "tenant-a",
								key: firstKey,
							});
							await expect(
								port.read({ dataset, tenant: "tenant-b", key: firstKey }),
							).rejects.toThrow("document record access denied");
							return Response.json(record);
						})
						.with(sessionReplay({ enabled: false }))
						.dependsOn(records),
				};
			});
			const selectedHttp = withAwsDynamoDocumentTable(httpDefinition, {
				records: true,
			});
			const source = defineAwsHttpSource({
				bindle: selectedHttp,
				applicationName: "web",
				environment: { HOBO_RESOURCE_0: first.tableArn },
				resolveStores: () => ({ records: engine }),
				verifyBinding: (claim) =>
					claim.kind !== "data" ||
					!claim.request ||
					(claim.request.dataset === dataset &&
						claim.request.keys.every((key) => key.tenant === "tenant-a")),
			});
			const httpMappers = awsHttpBindleMappers(
				{
					source,
					main: fileURLToPath(import.meta.url),
					authType: "IamAuth",
					maxEnvironments: 2,
					rateLimit: 100,
					sourceFence: {
						sourceDigest: `sha256:${"a".repeat(64)}`,
						environmentDigest: `sha256:${"b".repeat(64)}`,
						proofRef: "host:test",
						verify: () => true,
					},
					verifySource: () => true,
				},
				awsDynamoDocumentTableMappers<
					import("../src/aws-http-runtime.js").AwsHttpEntrypoint,
					unknown
				>(),
			);
			const httpMapping = await Effect.runPromise(
				mapBindleToAlchemy(selectedHttp, httpMappers, {
					assessRequirements: () => ({ status: "supported" as const }),
				}).pipe(
					Effect.provideService(StackContext, {
						name: "shop",
						stage: "test",
						resources: {},
						bindings: {},
						actions: {},
					}),
					Effect.provideService(Stage, "test"),
					Effect.provideService(AlchemyContext, {
						dotAlchemy: "/tmp",
						dev: false,
						adopt: false,
					}),
				) as Effect.Effect<import("@hobo/iac-alchemy").AlchemyBindleMapping>,
			);
			expect(httpMapping.primary.web?.Type).toBe(WebFunction.Type);
			const httpTable = httpMapping.primary.records;
			if (!httpTable || httpTable.Type !== Table.Type)
				throw new Error("HTTP document table mapping missing");
			expect((await reconcileTable(httpTable, layer)).tableArn).toBe(
				first.tableArn,
			);
			const response = await source.fetch(new Request("https://app.test/"));
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual(firstRecord);
		},
		60_000,
	);
	official(
		"provisions the mapped WebSocket API in the official AWS Emulator",
		async () => {
			const endpoint = new URL(process.env.HOBO_ALCHEMY_AWS_ENDPOINT ?? "");
			if (
				endpoint.protocol !== "https:" ||
				!["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname)
			)
				throw Error("AWS Emulator endpoint must be HTTPS loopback");
			const caPath = process.env.HOBO_ALCHEMY_AWS_CA;
			if (!caPath) throw Error("AWS Emulator CA is required");
			const layer = Layer.mergeAll(
				environment(endpoint.origin),
				NodeHttpClient.layerUndiciOptions({
					connect: { ca: await readFile(caPath), servername: "localhost" },
				}),
			);
			const definition = bindle("shop", (b) => ({
				socket: b.websocket().with(sessionReplay({ enabled: false })),
			}));
			const mapped = await Effect.runPromise(
				mapBindleToAlchemy(definition, awsBindleMappers(), {
					assessRequirements: () => ({ status: "supported" }),
				}).pipe(
					Effect.provideService(StackContext, {
						name: "shop",
						stage: "test",
						resources: {},
						bindings: {},
						actions: {},
					}),
				) as Effect.Effect<import("@hobo/iac-alchemy").AlchemyBindleMapping>,
			);
			const resource = mapped.primary.socket;
			if (!resource || resource.Type !== Api.Type)
				throw Error("WebSocket API mapping missing");
			const api = resource as Api;
			const result = await Effect.runPromise(
				Effect.gen(function* () {
					const provider = yield* Provider.Provider<Api>(Api.Type);
					return yield* provider.reconcile({
						id: api.LogicalId,
						fqn: api.FQN,
						instanceId: randomUUID(),
						session: noopSession,
						bindings: [],
						news: api.Props,
						olds: undefined,
						output: undefined,
					});
				}).pipe(
					Effect.provide(ApiProvider()),
					Effect.provide(layer),
				) as Effect.Effect<Api["Attributes"], Provider.ProviderError, never>,
			);
			expect(result.apiId).toBeTruthy();
			expect(result.protocolType).toBe("WEBSOCKET");
		},
		30_000,
	);
	official(
		"provisions the mapped auth user pool in the official AWS Emulator",
		async () => {
			const endpoint = new URL(process.env.HOBO_ALCHEMY_AWS_ENDPOINT ?? "");
			if (
				endpoint.protocol !== "https:" ||
				!["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname)
			)
				throw Error("AWS Emulator endpoint must be HTTPS loopback");
			const caPath = process.env.HOBO_ALCHEMY_AWS_CA;
			if (!caPath) throw Error("AWS Emulator CA is required");
			const layer = Layer.mergeAll(
				environment(endpoint.origin),
				NodeHttpClient.layerUndiciOptions({
					connect: { ca: await readFile(caPath), servername: "localhost" },
				}),
			);
			const definition = bindle("shop", (b) => ({ identity: b.auth() }));
			const mapped = await Effect.runPromise(
				mapBindleToAlchemy(definition, awsBindleMappers(), {
					assessRequirements: () => ({ status: "supported" }),
				}).pipe(
					Effect.provideService(StackContext, {
						name: "shop",
						stage: "test",
						resources: {},
						bindings: {},
						actions: {},
					}),
				) as Effect.Effect<import("@hobo/iac-alchemy").AlchemyBindleMapping>,
			);
			const resource = mapped.primary.identity;
			if (!resource || resource.Type !== UserPool.Type)
				throw Error("user pool mapping missing");
			const pool = resource as UserPool;
			const result = await Effect.runPromise(
				Effect.gen(function* () {
					const provider = yield* Provider.Provider<UserPool>(UserPool.Type);
					return yield* provider.reconcile({
						id: pool.LogicalId,
						fqn: pool.FQN,
						instanceId: randomUUID(),
						session: noopSession,
						bindings: [],
						news: pool.Props,
						olds: undefined,
						output: undefined,
					});
				}).pipe(
					Effect.provide(UserPoolProvider()),
					Effect.provide(layer),
				) as Effect.Effect<
					UserPool["Attributes"],
					Provider.ProviderError,
					never
				>,
			);
			expect(result.userPoolId).toBeTruthy();
		},
		30_000,
	);
	official(
		"reconciles the mapped Secrets Manager resource through the official AWS Emulator",
		async () => {
			const endpoint = new URL(process.env.HOBO_ALCHEMY_AWS_ENDPOINT ?? "");
			if (
				endpoint.protocol !== "https:" ||
				!["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname)
			)
				throw new Error("AWS Emulator endpoint must be HTTPS loopback");
			const caPath = process.env.HOBO_ALCHEMY_AWS_CA;
			if (!caPath) throw new Error("AWS Emulator CA is required");
			const ca = await readFile(caPath);
			const layer = Layer.mergeAll(
				environment(endpoint.origin, "secret"),
				NodeHttpClient.layerUndiciOptions({
					connect: { ca, servername: "localhost" },
				}),
			);
			const definition = bindle("shop", (b) => ({
				credentials: b.secret().allow("put", "access"),
			}));
			const selected = withAwsVersionedSecret(definition, {
				credentials: true,
			});
			const mapped = await Effect.runPromise(
				mapBindleToAlchemy(selected, awsVersionedSecretBindleMappers(), {
					assessRequirements: () => ({ status: "supported" }),
				}).pipe(
					Effect.provideService(StackContext, {
						name: "shop",
						stage: "test",
						resources: {},
						bindings: {},
						actions: {},
					}),
				) as Effect.Effect<import("@hobo/iac-alchemy").AlchemyBindleMapping>,
			);
			const secret = mapped.primary.credentials;
			if (!secret || secret.Type !== Secret.Type)
				throw new Error("secret mapping missing");
			const output = await Effect.runPromise(
				Effect.gen(function* () {
					const provider = yield* Provider.Provider<Secret>(Secret.Type);
					return yield* provider.reconcile({
						id: secret.LogicalId,
						fqn: secret.FQN,
						instanceId: "12345678901234567890123456789012",
						session: noopSession,
						bindings: [],
						news: secret.Props,
						olds: undefined,
						output: undefined,
					});
				}).pipe(
					Effect.provide(SecretProvider()),
					Effect.provide(layer),
				) as Effect.Effect<Secret["Attributes"], Provider.ProviderError, never>,
			);
			expect(output.secretArn).toContain(
				":secretsmanager:us-east-1:000000000000:secret:",
			);
			expect(output.versionId).toBeUndefined();
			try {
				let authorized = true;
				const store = createAwsSecretStore({
					grant: {
						secretArn: output.secretArn,
						resourceEpoch: `sha256:${"a".repeat(64)}`,
						grantEpoch: `sha256:${"b".repeat(64)}`,
						allow: ["put", "access"],
					},
					verify: () => authorized,
					layer,
				});
				let retained: AwsSecretStore | undefined;
				const application = bindle("shop", (b) => {
					const credentials = b.secret().allow("put", "access");
					return {
						credentials,
						web: b
							.web((context?: BindleRuntimeContext) => async () => {
								retained = awsHttpBindings(context).secret("credentials");
								const current = await retained.access();
								return Response.json({
									version: current.versionId,
									bytes: [...current.value],
								});
							})
							.with(sessionReplay({ enabled: false }))
							.dependsOn(credentials),
					};
				});
				const selectedApplication = withAwsVersionedSecret(application, {
					credentials: true,
				});
				const source = defineAwsHttpSource({
					bindle: selectedApplication,
					applicationName: "web",
					environment: { HOBO_RESOURCE_0: output.secretArn },
					resolveStores: () => ({ credentials: store }),
					verifyBinding: () => authorized,
				});
				const first = randomUUID();
				const second = randomUUID();
				expect(await store.put(new Uint8Array([1, 2]), first)).toBe(first);
				await new Promise((resolveDelay) => setTimeout(resolveDelay, 1_100));
				expect(await store.put(new Uint8Array([3, 4]), second)).toBe(second);
				expect(await store.access()).toEqual({
					versionId: second,
					value: new Uint8Array([3, 4]),
				});
				expect(await store.accessVersion(first)).toEqual(
					new Uint8Array([1, 2]),
				);
				expect(new Set(await store.listVersions())).toEqual(
					new Set([first, second]),
				);
				const response = await source.fetch(new Request("https://app.test/"));
				expect(response.status).toBe(200);
				expect(await response.json()).toEqual({
					version: second,
					bytes: [3, 4],
				});
				if (!retained) throw new Error("secret binding missing");
				await expect(retained.access()).rejects.toMatchObject({
					code: "AWS_SECRET_DENIED",
				});
				authorized = false;
				expect(
					(await source.fetch(new Request("https://app.test/"))).status,
				).toBe(503);
				await expect(store.access()).rejects.toMatchObject({
					code: "AWS_SECRET_DENIED",
				});
			} finally {
				await Effect.runPromise(
					SecretsManager.deleteSecret({
						SecretId: output.secretArn,
						ForceDeleteWithoutRecovery: true,
						region: "us-east-1",
					}).pipe(Effect.provide(layer)) as Effect.Effect<unknown>,
				);
			}
		},
		30_000,
	);
	official(
		"precreates the mapped S3 bucket through the official AWS Emulator",
		async () => {
			const endpoint = new URL(process.env.HOBO_ALCHEMY_AWS_ENDPOINT ?? "");
			if (
				endpoint.protocol !== "https:" ||
				!["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname)
			) {
				throw new Error("AWS Emulator endpoint must be HTTPS loopback");
			}
			const caPath = process.env.HOBO_ALCHEMY_AWS_CA;
			if (!caPath) throw new Error("AWS Emulator CA is required");
			const ca = await readFile(caPath);
			const layer = Layer.mergeAll(
				environment(endpoint.origin),
				NodeHttpClient.layerUndiciOptions({
					connect: { ca, servername: "localhost" },
				}),
			);
			const { bucket } = await mappedResources(false, true);
			const first = await precreate(bucket, layer);
			const second = await precreate(bucket, layer);
			expect(first.bucketArn).toBe(`arn:aws:s3:::${first.bucketName}`);
			expect(second.bucketName).toBe(first.bucketName);
			let authorized = true;
			const store = createAwsS3Store({
				grant: {
					bucketName: first.bucketName,
					accountId: "000000000000",
					region: "us-east-1",
					resourceEpoch: `sha256:${"a".repeat(64)}`,
					grantEpoch: `sha256:${"b".repeat(64)}`,
					allow: ["read", "write", "delete"],
				},
				verify: (_grant, _operation, key) =>
					authorized && key.startsWith("tenant-a/"),
				layer,
			});
			const body = new Uint8Array([0, 255, 7]);
			const digest = `sha256:${createHash("sha256").update(body).digest("hex")}`;
			const object = {
				name: "tenant-a/object",
				contentType: "application/octet-stream",
				digest,
				size: body.length,
				body,
			};
			expect(await store.read(object.name)).toBeUndefined();
			const wit = createAwsS3WitHost(store);
			expect(await wit.write({ ...object, size: BigInt(object.size) })).toEqual(
				{ tag: "ok" },
			);
			expect(await wit.read(object.name)).toEqual({
				tag: "ok",
				val: { ...object, size: BigInt(object.size) },
			});
			expect(await wit.read("tenant-b/object")).toEqual({
				tag: "denied",
				val: "forbidden",
			});
			expect(
				await wit.write({
					...object,
					size: BigInt(object.size),
					digest: `sha256:${"0".repeat(64)}`,
				}),
			).toEqual({ tag: "denied", val: "invalid-argument" });
			expect(await wit.delete(object.name)).toEqual({ tag: "ok" });
			await store.write(object);
			expect(await store.read(object.name)).toEqual(object);
			const emptyBody = new Uint8Array();
			const emptyObject = {
				...object,
				name: "tenant-a/empty",
				size: 0,
				body: emptyBody,
				digest: `sha256:${createHash("sha256").update(emptyBody).digest("hex")}`,
			};
			await store.write(emptyObject);
			expect(await store.read(emptyObject.name)).toEqual(emptyObject);
			await store.delete(emptyObject.name);
			await expect(store.read("tenant-b/object")).rejects.toMatchObject({
				code: "AWS_S3_DENIED",
			});
			authorized = false;
			await expect(store.delete(object.name)).rejects.toMatchObject({
				code: "AWS_S3_DENIED",
			});
			authorized = true;
			await store.delete(object.name);
			expect(await store.read(object.name)).toBeUndefined();
		},
	);
	official(
		"precreates the mapped SQS queue through the official AWS Emulator",
		async () => {
			const endpoint = new URL(process.env.HOBO_ALCHEMY_AWS_ENDPOINT ?? "");
			if (
				endpoint.protocol !== "https:" ||
				!["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname)
			) {
				throw new Error("AWS Emulator endpoint must be HTTPS loopback");
			}
			const caPath = process.env.HOBO_ALCHEMY_AWS_CA;
			if (!caPath) throw new Error("AWS Emulator CA is required");
			const ca = await readFile(caPath);
			const layer = Layer.mergeAll(
				environment(endpoint.origin, "queue"),
				NodeHttpClient.layerUndiciOptions({
					connect: { ca, servername: "localhost" },
				}),
			);
			const { queue } = await mappedResources(
				false,
				false,
				false,
				false,
				`jobs${randomUUID().replaceAll("-", "")}`,
			);
			const first = await precreateQueue(queue, layer);
			const second = await precreateQueue(queue, layer);
			expect(first.queueArn).toBe(
				`arn:aws:sqs:us-east-1:000000000000:${first.queueName}`,
			);
			expect(second.queueName).toBe(first.queueName);
			const other = await precreateQueue(
				(
					await mappedResources(
						false,
						false,
						false,
						false,
						`other${randomUUID().replaceAll("-", "")}`,
					)
				).queue,
				layer,
			);
			const body = `queue-route:${randomUUID()}`;
			await Effect.runPromise(
				SQS.sendMessage({ QueueUrl: first.queueUrl, MessageBody: body }).pipe(
					Effect.provide(layer),
				) as Effect.Effect<unknown, unknown, never>,
			);
			const receive = (queueUrl: string) =>
				Effect.runPromise(
					SQS.receiveMessage({ QueueUrl: queueUrl }).pipe(
						Effect.provide(layer),
					) as Effect.Effect<
						{ Messages?: { Body?: string }[] },
						unknown,
						never
					>,
				);
			expect((await receive(other.queueUrl)).Messages ?? []).toEqual([]);
			expect((await receive(first.queueUrl)).Messages).toMatchObject([
				{ Body: body },
			]);
		},
	);
	moto(
		"reconciles the mapped KMS key through Moto",
		async () => {
			const endpoint = new URL(process.env.HOBO_ALCHEMY_KMS_EMULATOR ?? "");
			if (
				endpoint.protocol !== "http:" ||
				!["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname)
			)
				throw new Error("KMS emulator endpoint must be HTTP loopback");
			const layer = Layer.mergeAll(
				environment(endpoint.origin),
				FetchHttpClient.layer,
			);
			const { key } = await mappedCrypto();
			const first = await Effect.runPromise(
				Effect.gen(function* () {
					const provider = yield* Provider.Provider<Key>(Key.Type);
					return yield* provider.reconcile({
						id: key.LogicalId,
						fqn: key.FQN,
						instanceId: "12345678901234567890123456789012",
						session: noopSession,
						bindings: [],
						news: key.Props,
						olds: undefined,
						output: undefined,
					});
				}).pipe(
					Effect.provide(KeyProvider()),
					AwsRetry.none,
					Effect.provide(layer),
				) as Effect.Effect<Key["Attributes"], Provider.ProviderError, never>,
			);
			expect(first.keyArn).toContain(":kms:us-east-1:123456789012:key/");
			expect(first.keyUsage).toBe("ENCRYPT_DECRYPT");
			expect(first.keySpec).toBe("SYMMETRIC_DEFAULT");
			const second = await Effect.runPromise(
				Effect.gen(function* () {
					const provider = yield* Provider.Provider<Key>(Key.Type);
					return yield* provider.reconcile({
						id: key.LogicalId,
						fqn: key.FQN,
						instanceId: "12345678901234567890123456789012",
						session: noopSession,
						bindings: [],
						news: key.Props,
						olds: key.Props,
						output: first,
					});
				}).pipe(
					Effect.provide(KeyProvider()),
					AwsRetry.none,
					Effect.provide(layer),
				) as Effect.Effect<Key["Attributes"], Provider.ProviderError, never>,
			);
			expect(second.keyId).toBe(first.keyId);
			const plaintext = new TextEncoder().encode("mapped key test");
			const cryptography = createAwsKmsCryptography({
				grant: {
					keyId: first.keyId,
					accountId: "123456789012",
					partition: "aws",
					region: "us-east-1",
					resourceEpoch: `sha256:${"a".repeat(64)}`,
					grantEpoch: `sha256:${"b".repeat(64)}`,
					allow: ["encrypt", "decrypt"],
				},
				verify: () => true,
				layer,
			});
			const encryptedByPort = await cryptography.encrypt({
				attemptId: "encrypt_attempt_123",
				data: plaintext,
			});
			expect(encryptedByPort.status).toBe("completed");
			if (encryptedByPort.status !== "completed")
				throw Error("encryption failed");
			expect(
				await cryptography.decrypt({
					attemptId: "decrypt_attempt_123",
					data: encryptedByPort.data,
				}),
			).toEqual({
				status: "completed",
				attemptId: "decrypt_attempt_123",
				data: plaintext,
			});
			const application = bindle("shop", (b) => {
				const key = b.crypto().allow("encrypt", "decrypt");
				return {
					key,
					web: b
						.web((context) => async () => {
							const scoped = awsHttpBindings(context).crypto("key");
							const encrypted = await scoped.encrypt({
								attemptId: "http_encrypt_1234",
								data: plaintext,
							});
							if (encrypted.status !== "completed")
								return new Response(null, { status: 500 });
							const decrypted = await scoped.decrypt({
								attemptId: "http_decrypt_1234",
								data: encrypted.data,
							});
							if (decrypted.status !== "completed")
								return new Response(null, { status: 500 });
							return Response.json({ data: Array.from(decrypted.data) });
						})
						.with(sessionReplay({ enabled: false }))
						.dependsOn(key),
				};
			});
			const source = defineAwsHttpSource({
				bindle: withAwsKmsCryptography(application, { key: true }),
				applicationName: "web",
				environment: { HOBO_RESOURCE_0: first.keyArn },
				resolveStores: () => ({ key: cryptography }),
				verifyBinding: (claim) =>
					claim.kind === "crypto" &&
					claim.resourceName === "key" &&
					claim.grant.keyId === first.keyId,
			});
			const appResponse = await source.fetch(new Request("https://app.test"));
			expect(appResponse.status).toBe(200);
			expect(await appResponse.json()).toEqual({ data: Array.from(plaintext) });
			const encrypted = await Effect.runPromise(
				KMS.encrypt({ KeyId: first.keyArn, Plaintext: plaintext }).pipe(
					AwsRetry.none,
					Effect.provide(layer),
				) as Effect.Effect<KMS.EncryptResponse, unknown, never>,
			);
			if (!encrypted.CiphertextBlob) throw Error("ciphertext missing");
			const decrypted = await Effect.runPromise(
				KMS.decrypt({
					KeyId: first.keyArn,
					CiphertextBlob: encrypted.CiphertextBlob,
				}).pipe(AwsRetry.none, Effect.provide(layer)) as Effect.Effect<
					KMS.DecryptResponse,
					unknown,
					never
				>,
			);
			const result = Redacted.isRedacted(decrypted.Plaintext)
				? Redacted.value(decrypted.Plaintext)
				: decrypted.Plaintext;
			expect(result).toEqual(plaintext);
		},
		30_000,
	);
	official(
		"reconciles the mapped SNS topic through the official AWS Emulator",
		async () => {
			const endpoint = new URL(process.env.HOBO_ALCHEMY_AWS_ENDPOINT ?? "");
			if (
				endpoint.protocol !== "https:" ||
				!["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname)
			) {
				throw new Error("AWS Emulator endpoint must be HTTPS loopback");
			}
			const caPath = process.env.HOBO_ALCHEMY_AWS_CA;
			if (!caPath) throw new Error("AWS Emulator CA is required");
			const ca = await readFile(caPath);
			const layer = Layer.mergeAll(
				environment(endpoint.origin, "topic"),
				NodeHttpClient.layerUndiciOptions({
					connect: { ca, servername: "localhost" },
				}),
			);
			const { topic, alerts } = await mappedResources(
				false,
				false,
				false,
				true,
			);
			const first = await reconcileTopic(topic, layer);
			const second = await reconcileTopic(topic, layer);
			const notification = await reconcileTopic(alerts, layer);
			expect(first.topicArn).toBe(
				`arn:aws:sns:us-east-1:000000000000:${first.topicName}`,
			);
			expect(second.topicArn).toBe(first.topicArn);
			expect(notification.topicArn).toBe(
				`arn:aws:sns:us-east-1:000000000000:${notification.topicName}`,
			);
			expect(notification.topicArn).not.toBe(first.topicArn);
			const queueName = `notification-${randomUUID()}`;
			const target = await Effect.runPromise(
				SQS.createQueue({
					QueueName: queueName,
					Attributes: {
						Policy: JSON.stringify({
							Version: "2012-10-17",
							Statement: [
								{
									Effect: "Allow",
									Principal: { Service: "sns.amazonaws.com" },
									Action: "sqs:SendMessage",
									Resource: `arn:aws:sqs:us-east-1:000000000000:${queueName}`,
									Condition: {
										ArnEquals: { "aws:SourceArn": notification.topicArn },
									},
								},
							],
						}),
					},
				}).pipe(Effect.provide(layer)) as Effect.Effect<
					{ QueueUrl?: string },
					unknown,
					never
				>,
			);
			if (!target.QueueUrl) throw Error("subscriber queue URL unavailable");
			const subscription = await Effect.runPromise(
				SNS.subscribe({
					TopicArn: notification.topicArn,
					Protocol: "sqs",
					Endpoint: `arn:aws:sqs:us-east-1:000000000000:${queueName}`,
				}).pipe(Effect.provide(layer)) as Effect.Effect<
					{ SubscriptionArn?: string },
					unknown,
					never
				>,
			);
			if (!subscription.SubscriptionArn)
				throw Error("subscriber ARN unavailable");
			const epoch = `sha256:${"a".repeat(64)}`;
			const publisher = createAwsNotificationPublisher({
				grant: {
					topicName: notification.topicName,
					accountId: "000000000000",
					partition: "aws",
					region: "us-east-1",
					resourceEpoch: epoch,
					grantEpoch: epoch,
				},
				verify: () => true,
				layer,
			});
			const body = `notification 🌎 ${randomUUID()}`;
			const definition = bindle("shop", (b) => {
				const alerts = b.notify().allow("send");
				return {
					alerts,
					web: b
						.web(
							(context) => async () =>
								Response.json(
									await awsHttpBindings(context)
										.notify("alerts")
										.send({ attemptId: "abcdefghijklmnop", body }),
								),
						)
						.with(sessionReplay({ enabled: false }))
						.dependsOn(alerts),
				};
			});
			const app = defineAwsHttpSource({
				bindle: withAwsSnsNotification(definition, { alerts: true }),
				applicationName: "web",
				environment: { HOBO_RESOURCE_0: notification.topicArn },
				resolveStores: () => ({ alerts: publisher }),
				verifyBinding: (claim) =>
					claim.kind === "notify" &&
					claim.grant.topicName === notification.topicName,
			});
			const sent = await (
				await app.fetch(new Request("https://app.test"))
			).json();
			expect(sent.status).toBe("accepted");
			const received = await Effect.runPromise(
				SQS.receiveMessage({
					QueueUrl: target.QueueUrl,
					WaitTimeSeconds: 5,
					MaxNumberOfMessages: 10,
				}).pipe(Effect.provide(layer)) as Effect.Effect<
					{ Messages?: { Body?: string }[] },
					unknown,
					never
				>,
			);
			expect(
				received.Messages?.some(
					(message) =>
						message.Body && JSON.parse(message.Body).Message === body,
				),
			).toBe(true);
			await Effect.runPromise(
				SNS.unsubscribe({ SubscriptionArn: subscription.SubscriptionArn }).pipe(
					Effect.provide(layer),
				) as Effect.Effect<unknown, unknown, never>,
			);
			await Effect.runPromise(
				SQS.deleteQueue({ QueueUrl: target.QueueUrl }).pipe(
					Effect.provide(layer),
				) as Effect.Effect<unknown, unknown, never>,
			);
		},
	);
	official(
		"reconciles a mapped durable topic journal and recovers an uncertain publish",
		async () => {
			const endpoint = new URL(process.env.HOBO_ALCHEMY_AWS_ENDPOINT ?? "");
			if (
				endpoint.protocol !== "https:" ||
				!["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname)
			)
				throw new Error("AWS Emulator endpoint must be HTTPS loopback");
			const caPath = process.env.HOBO_ALCHEMY_AWS_CA;
			if (!caPath) throw new Error("AWS Emulator CA is required");
			const ca = await readFile(caPath);
			const layer = Layer.mergeAll(
				environment(endpoint.origin, "kv", randomUUID().replaceAll("-", "")),
				NodeHttpClient.layerUndiciOptions({
					connect: { ca, servername: "localhost" },
				}),
			);
			const { table } = await mappedDurableTopic();
			const target = await reconcileTable(table, layer);
			const atomic = createAwsTopicAtomicStore({
				grant: {
					tableName: target.tableName,
					accountId: "000000000000",
					partition: "aws",
					region: "us-east-1",
					resourceEpoch: `sha256:${"a".repeat(64)}`,
					grantEpoch: `sha256:${"b".repeat(64)}`,
					allow: ["get", "set"],
				},
				verify: () => true,
				layer,
			});
			let loseReply = false;
			const store = createAtomicDurableTopicJournalStore({
				load: atomic.load,
				async compareAndSwap(revision, bytes) {
					const result = await atomic.compareAndSwap(revision, bytes);
					if (loseReply && result.status === "committed") {
						loseReply = false;
						return { status: "unknown" };
					}
					return result;
				},
			});
			const apply = (
				id: string,
				method: string,
				request: TopicJournalRequest,
			) =>
				runDurableTopicJournalWithStore(
					store,
					{
						operation: durableMessagingOperation(10_000, id.padStart(16, "0")),
						scope: { tenant: "tenant", instance: "app" },
						semanticDigest: `sha256:${"c".repeat(64)}`,
						method,
						request: new TextEncoder().encode(JSON.stringify(request)),
					},
					() => 1_000,
					() => true,
					(state, now, encoded) =>
						reduceDurableTopic(
							state,
							method,
							JSON.parse(Buffer.from(encoded, "base64").toString()),
							now,
						),
				);
			expect(
				await apply("1", "ensure-topic", { operation: {}, topic: "orders" }),
			).toMatchObject({ status: "committed" });
			const message = {
				operation: {},
				topic: "orders",
				message: {
					id: "m1",
					subject: "created",
					payload: "AA==",
					attributes: [],
				},
			};
			loseReply = true;
			expect(await apply("2", "publish", message)).toMatchObject({
				status: "unknown",
			});
			expect(await apply("2", "publish", message)).toEqual({
				status: "committed",
				value: '{"messageId":"m1","sequence":1}',
			});
			expect(
				await apply("2", "publish", { ...message, topic: "other" }),
			).toEqual({ status: "rejected", code: "operation-conflict" });
		},
	);

	official(
		"routes an asynchronous application topic through the mapped DynamoDB journal",
		async () => {
			const endpoint = new URL(process.env.HOBO_ALCHEMY_AWS_ENDPOINT ?? "");
			if (
				endpoint.protocol !== "https:" ||
				!["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname)
			)
				throw new Error("AWS Emulator endpoint must be HTTPS loopback");
			const caPath = process.env.HOBO_ALCHEMY_AWS_CA;
			if (!caPath) throw new Error("AWS Emulator CA is required");
			const layer = Layer.mergeAll(
				environment(endpoint.origin, "kv", randomUUID().replaceAll("-", "")),
				NodeHttpClient.layerUndiciOptions({
					connect: { ca: await readFile(caPath), servername: "localhost" },
				}),
			);
			const { table } = await mappedDurableTopic();
			const target = await reconcileTable(table, layer);
			const atomic = createAwsTopicAtomicStore({
				grant: {
					tableName: target.tableName,
					accountId: "000000000000",
					partition: "aws",
					region: "us-east-1",
					resourceEpoch: `sha256:${"a".repeat(64)}`,
					grantEpoch: `sha256:${"b".repeat(64)}`,
					allow: ["get", "set"],
				},
				verify: () => true,
				layer,
			});
			let loseReply = false;
			const topic = `orders-${randomUUID()}`;
			const port = createAtomicTopicPort({
				store: {
					load: atomic.load,
					async compareAndSwap(revision, bytes) {
						const result = await atomic.compareAndSwap(revision, bytes);
						if (loseReply && result.status === "committed") {
							loseReply = false;
							return { status: "unknown" };
						}
						return result;
					},
				},
				scope: { tenant: "tenant", instance: "app" },
				semanticDigest: `sha256:${"c".repeat(64)}`,
				topic,
				now: () => 1_000,
				authorize: () => true,
			});
			const fresh = () =>
				durableMessagingOperation(10_000, randomUUID().replaceAll("-", ""));
			expect(
				await port.ensureTopic({ operation: fresh(), topic }),
			).toMatchObject({ status: "committed" });
			const definition = bindle("topic-app", (b) => {
				const events = b.topic().allow("publish");
				return {
					events,
					web: b.web(() => () => new Response("ok")).dependsOn(events),
				};
			});
			const host = createBindleTopicWitHost(
				port,
				{
					bindleName: definition.name,
					applicationName: "web",
					resources: definition.resources,
					edges: definition.edges,
					bindings: [{ resourceName: "events", topic, subscriptions: [] }],
				},
				{
					lifecycle: createDurableMessagingLifecycle(),
					limitsGrant: createDurableMessagingLimitsGrant(),
					verify: (claim) => claim.port === port,
				},
			);
			const operation = fresh();
			const message = {
				id: `m-${randomUUID()}`,
				subject: "created",
				payload: new Uint8Array([0, 255]),
				attributes: [],
			};
			const input = {
				operation: { id: operation.id, expiresAtMs: 10_000n },
				message,
			};
			loseReply = true;
			expect(await host.topic("events").publish(input)).toMatchObject({
				tag: "unknown",
			});
			expect(await host.topic("events").publish(input)).toMatchObject({
				tag: "committed",
				val: { messageId: message.id, sequence: 1n },
			});
			expect(
				await host
					.topic("events")
					.publish({ ...input, message: { ...message, subject: "changed" } }),
			).toEqual({ tag: "rejected", val: "operation-conflict" });
			const applicationPort = createAtomicTopicPort({
				store: atomic,
				scope: { tenant: "tenant", instance: "app" },
				topic,
				semanticDigest: `sha256:${"c".repeat(64)}`,
				now: () => 1_000,
				authorize: () => true,
			});
			let retained:
				| ReturnType<ReturnType<typeof awsHttpBindings>["topic"]>
				| undefined;
			let authorized = true;
			const app = bindle("topic-app", (b) => {
				const events = b.topic().allow("publish");
				return {
					events,
					web: b
						.web((context) => async () => {
							retained = awsHttpBindings(context).topic("events");
							return Response.json(
								await retained.publish({
									operation: fresh(),
									message: { ...message, id: `app-${randomUUID()}` },
								}),
							);
						})
						.with(sessionReplay({ enabled: false }))
						.dependsOn(events),
				};
			});
			const source = defineAwsHttpSource({
				bindle: withAwsDynamoDurableTopic(app, { events: true }),
				applicationName: "web",
				environment: { HOBO_RESOURCE_0: String(target.tableArn) },
				resolveStores: () => ({ events: applicationPort }),
				verifyBinding: (claim) =>
					authorized &&
					claim.kind === "topic" &&
					claim.grant.tableName === target.tableName &&
					claim.topic === topic,
			});
			const response = await source.fetch(new Request("https://app.test"));
			expect(response.status).toBe(200);
			expect(await response.json()).toMatchObject({
				status: "committed",
				value: { sequence: 2 },
			});
			expect(retained).toBeDefined();
			expect(
				await retained?.publish({ operation: fresh(), message }),
			).toMatchObject({ status: "unknown" });
			authorized = false;
			expect((await source.fetch(new Request("https://app.test"))).status).toBe(
				503,
			);
		},
	);

	official(
		"routes shared topic subscriptions and dead letters through the mapped AWS journal",
		async () => {
			const endpoint = new URL(process.env.HOBO_ALCHEMY_AWS_ENDPOINT ?? "");
			if (
				endpoint.protocol !== "https:" ||
				!["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname)
			)
				throw new Error("AWS Emulator endpoint must be HTTPS loopback");
			const caPath = process.env.HOBO_ALCHEMY_AWS_CA;
			if (!caPath) throw new Error("AWS Emulator CA is required");
			const layer = Layer.mergeAll(
				environment(endpoint.origin, "kv"),
				NodeHttpClient.layerUndiciOptions({
					connect: { ca: await readFile(caPath), servername: "localhost" },
				}),
			);
			const infrastructure = bindle("topic-bus", (b) => ({
				events: b.topic(),
				dead: b.topic(),
			}));
			const mapped = await Effect.runPromise(
				mapBindleToAlchemy(
					withAwsDynamoDurableTopicBus(infrastructure, ["events", "dead"]),
					awsDynamoDurableTopicBusMappers(["events", "dead"]),
					{ assessRequirements: () => ({ status: "supported" as const }) },
				).pipe(
					Effect.provideService(StackContext, {
						name: "topic-bus",
						stage: "test",
						resources: {},
						bindings: {},
						actions: {},
					}),
				) as Effect.Effect<import("@hobo/iac-alchemy").AlchemyBindleMapping>,
			);
			expect(mapped.resources).toHaveLength(1);
			expect(mapped.primary.events).toBe(mapped.primary.dead);
			const table = mapped.primary.dead;
			if (!table || table.Type !== Table.Type)
				throw Error("topic table mapping missing");
			const target = await reconcileTable(table, layer);
			const atomic = createAwsTopicAtomicStore({
				grant: {
					tableName: target.tableName,
					accountId: "000000000000",
					partition: "aws",
					region: "us-east-1",
					resourceEpoch: `sha256:${"a".repeat(64)}`,
					grantEpoch: `sha256:${"b".repeat(64)}`,
					allow: ["get", "set"],
				},
				verify: () => true,
				layer,
			});
			const freshOp = () =>
				durableMessagingOperation(10_000, randomUUID().replaceAll("-", ""));
			const message = {
				id: "initial",
				subject: "created",
				payload: new Uint8Array([0, 255]),
				attributes: [],
			};
			const makeMember = (topic: string, extra: string) =>
				createAtomicTopicPort({
					store: atomic,
					scope: { tenant: "tenant", instance: "app" },
					topic,
					additionalTopics: [extra],
					semanticDigest: `sha256:${"d".repeat(64)}`,
					now: () => 1_000,
					authorize: () => true,
				});
			const eventsPort = makeMember("events", "dead");
			const deadPort = makeMember("dead", "events");
			const ackOperation = freshOp();
			let ackChecks = 0;
			const sharedDefinition = bindle("topic-app", (b) => {
				const events = b.topic().allow("publish", "subscribe");
				const dead = b.topic().allow("publish", "subscribe");
				return {
					events,
					dead,
					web: b
						.web((context) => async () => {
							const binding = awsHttpBindings(context);
							const first = await binding.topic("events").publish({
								operation: freshOp(),
								message: { ...message, id: "event-1" },
							});
							const second = await binding.topic("dead").publish({
								operation: freshOp(),
								message: { ...message, id: "dead-1" },
							});
							const subscribed = await binding
								.topic("events")
								.ensureSubscription({
									operation: freshOp(),
									subscription: {
										consumerGroup: "workers",
										deadLetterTopic: "dead",
										maxDeliveryAttempts: 1,
										startAt: "earliest",
									},
								});
							const denied = await binding.topic("events").consume({
								operation: freshOp(),
								consumerGroup: "other",
								maxMessages: 1,
								visibilityTimeoutMs: 100,
							});
							const consumed = await binding.topic("events").consume({
								operation: freshOp(),
								consumerGroup: "workers",
								maxMessages: 1,
								visibilityTimeoutMs: 100,
							});
							const delivery =
								consumed.status === "committed" ? consumed.value[0] : undefined;
							const acknowledgement =
								delivery === undefined
									? undefined
									: {
											operation: ackOperation,
											consumerGroup: "workers",
											messageId: delivery.message.id,
											sequence: delivery.sequence,
											leaseId: delivery.leaseId,
										};
							const beforeAck = await atomic.load();
							const uncertainAck =
								acknowledgement === undefined
									? undefined
									: await binding.topic("events").ack(acknowledgement);
							const afterUnknown = await atomic.load();
							const acknowledged =
								acknowledgement === undefined
									? undefined
									: await binding.topic("events").ack(acknowledgement);
							const afterRetry = await atomic.load();
							const ackPersistedAndReplayed =
								beforeAck.status === "available" &&
								afterUnknown.status === "available" &&
								afterRetry.status === "available" &&
								afterUnknown.revision === beforeAck.revision + 1 &&
								afterRetry.revision === afterUnknown.revision + 1 &&
								!Buffer.from(beforeAck.bytes).equals(afterUnknown.bytes) &&
								Buffer.from(afterUnknown.bytes).equals(afterRetry.bytes);
							const review = await binding.topic("dead").ensureSubscription({
								operation: freshOp(),
								subscription: {
									consumerGroup: "review",
									deadLetterTopic: "events",
									maxDeliveryAttempts: 1,
									startAt: "latest",
								},
							});
							const publishedAgain = await binding.topic("events").publish({
								operation: freshOp(),
								message: { ...message, id: "event-2" },
							});
							const retry = await binding.topic("events").consume({
								operation: freshOp(),
								consumerGroup: "workers",
								maxMessages: 1,
								visibilityTimeoutMs: 100,
							});
							const retryItem =
								retry.status === "committed" ? retry.value[0] : undefined;
							const rejected =
								retryItem === undefined
									? undefined
									: await binding.topic("events").nack({
											operation: freshOp(),
											consumerGroup: "workers",
											messageId: retryItem.message.id,
											sequence: retryItem.sequence,
											leaseId: retryItem.leaseId,
											reason: "failed",
										});
							const deadDelivery = await binding.topic("dead").consume({
								operation: freshOp(),
								consumerGroup: "review",
								maxMessages: 1,
								visibilityTimeoutMs: 100,
							});
							return Response.json({
								first,
								second,
								subscribed,
								denied,
								consumed,
								uncertainAck,
								acknowledged,
								ackPersistedAndReplayed,
								review,
								publishedAgain,
								rejected,
								deadDelivery,
							});
						})
						.with(sessionReplay({ enabled: false }))
						.dependsOn(events, dead),
				};
			});
			const shared = withAwsDynamoDurableTopicBus(sharedDefinition, [
				"events",
				"dead",
			]);
			const sharedSource = defineAwsHttpSource({
				bindle: shared,
				applicationName: "web",
				environment: {
					HOBO_RESOURCE_0: String(target.tableArn),
					HOBO_RESOURCE_1: String(target.tableArn),
				},
				resolveStores: () => ({ events: eventsPort, dead: deadPort }),
				verifyBinding: (claim) => {
					if (
						claim.kind !== "topic" ||
						claim.grant.tableName !== target.tableName
					)
						return false;
					if (claim.request === undefined) return true;
					if (claim.request.kind === "ack" && ++ackChecks === 2) return false;
					const expectedGroup = claim.topic === "events" ? "workers" : "review";
					const expectedDead = claim.topic === "events" ? "dead" : "events";
					return claim.request.kind === "ensure-subscription"
						? claim.request.input.subscription.consumerGroup ===
								expectedGroup &&
								claim.request.input.subscription.deadLetterTopic ===
									expectedDead
						: claim.request.input.consumerGroup === expectedGroup;
				},
			});
			const sharedResponse = await sharedSource.fetch(
				new Request("https://app.test"),
			);
			expect(sharedResponse.status).toBe(200);
			expect(await sharedResponse.json()).toMatchObject({
				first: {
					status: "committed",
					value: { messageId: "event-1", sequence: 1 },
				},
				second: {
					status: "committed",
					value: { messageId: "dead-1", sequence: 1 },
				},
				subscribed: {
					status: "committed",
					value: {
						subscription: {
							topic: "events",
							consumerGroup: "workers",
							deadLetterTopic: "dead",
						},
					},
				},
				denied: { status: "unknown" },
				consumed: {
					status: "committed",
					value: [{ message: { id: "event-1" }, sequence: 1 }],
				},
				uncertainAck: { status: "unknown", operation: ackOperation },
				ackPersistedAndReplayed: true,
				acknowledged: {
					status: "committed",
					value: { messageId: "event-1", sequence: 1 },
				},
				review: { status: "committed" },
				publishedAgain: { status: "committed" },
				rejected: {
					status: "committed",
					value: { messageId: "event-2", disposition: "dead-lettered" },
				},
				deadDelivery: {
					status: "committed",
					value: [
						{
							deadLetter: {
								sourceTopic: "events",
								originalMessageId: "event-2",
							},
						},
					],
				},
			});
			expect(ackChecks).toBe(4);
		},
	);

	official(
		"reconciles the mapped DynamoDB table through the official AWS Emulator",
		async () => {
			const endpoint = new URL(process.env.HOBO_ALCHEMY_AWS_ENDPOINT ?? "");
			if (
				endpoint.protocol !== "https:" ||
				!["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname)
			)
				throw new Error("AWS Emulator endpoint must be HTTPS loopback");
			const caPath = process.env.HOBO_ALCHEMY_AWS_CA;
			if (!caPath) throw new Error("AWS Emulator CA is required");
			const ca = await readFile(caPath);
			const layer = Layer.mergeAll(
				environment(endpoint.origin, "kv"),
				NodeHttpClient.layerUndiciOptions({
					connect: { ca, servername: "localhost" },
				}),
			);
			const { table } = await mappedResources(true);
			const result = await reconcileTable(table, layer);
			expect(result.tableArn).toBe(
				`arn:aws:dynamodb:us-east-1:000000000000:table/${result.tableName}`,
			);
			expect(result.partitionKey).toBe("pk");
			expect(result.billingMode).toBe("PAY_PER_REQUEST");
			let authorized = true;
			const store = createAwsDynamoKvStore({
				grant: {
					tableName: result.tableName,
					accountId: "000000000000",
					partition: "aws",
					region: "us-east-1",
					resourceEpoch: `sha256:${"a".repeat(64)}`,
					grantEpoch: `sha256:${"b".repeat(64)}`,
					allow: ["get", "set", "delete"],
				},
				verify: () => authorized,
				layer,
			});
			expect(await store.get("user:1")).toBeUndefined();
			const wit = createAwsKvWitHost(store);
			expect(await wit.set("user:1", new Uint8Array([4, 5]))).toEqual({
				tag: "ok",
			});
			expect(await wit.get("user:1")).toEqual({
				tag: "ok",
				val: new Uint8Array([4, 5]),
			});
			expect(await wit.delete("user:1")).toEqual({ tag: "ok" });
			await store.set({ key: "user:1", value: new Uint8Array([0, 255, 7]) });
			expect(await store.exists("user:1")).toBe(true);
			expect(await store.get("user:1")).toEqual(new Uint8Array([0, 255, 7]));
			authorized = false;
			await expect(store.delete("user:1")).rejects.toMatchObject({
				code: "AWS_KV_DENIED",
			});
			authorized = true;
			expect(await store.exists("user:1")).toBe(true);
			await store.delete("user:1");
			expect(await store.exists("user:1")).toBe(false);

			const atomicOptions = {
				grant: {
					tableName: result.tableName,
					accountId: "000000000000",
					partition: "aws",
					region: "us-east-1",
					resourceEpoch: `sha256:${"a".repeat(64)}`,
					grantEpoch: `sha256:${"b".repeat(64)}`,
					allow: ["get", "set"] as const,
				},
				verify: () => authorized,
				layer,
			};
			await store.delete("queue-state");
			const atomic = createAwsQueueAtomicStore(atomicOptions);
			expect(await atomic.load()).toEqual({ status: "missing" });
			expect(await atomic.compareAndSwap(0, new Uint8Array([1]))).toEqual({
				status: "committed",
			});
			expect(await atomic.compareAndSwap(0, new Uint8Array([9]))).toEqual({
				status: "unknown",
			});
			const reopened = createAwsQueueAtomicStore(atomicOptions);
			expect(await reopened.load()).toEqual({
				status: "available",
				revision: 1,
				bytes: new Uint8Array([1]),
			});
			const results = await Promise.all([
				atomic.compareAndSwap(1, new Uint8Array([2])),
				reopened.compareAndSwap(1, new Uint8Array([3])),
			]);
			expect(
				results.filter((value) => value.status === "committed"),
			).toHaveLength(1);
			expect(
				results.filter((value) => value.status === "unknown"),
			).toHaveLength(1);
			const final = await reopened.load();
			expect(final.status).toBe("available");
			if (final.status !== "available")
				throw new Error("atomic state unavailable");
			expect(final.revision).toBe(2);
			expect([2, 3]).toContain(final.bytes[0]);
			authorized = false;
			expect(await atomic.load()).toEqual({ status: "unavailable" });
			expect(await atomic.compareAndSwap(2, new Uint8Array([4]))).toEqual({
				status: "unknown",
			});
			authorized = true;
			await store.delete("queue-state");
			let clock = 1000;
			let loseResponse = true;
			const lossy = {
				load: atomic.load,
				async compareAndSwap(revision: number, bytes: Uint8Array) {
					const written = await atomic.compareAndSwap(revision, bytes);
					if (loseResponse && written.status === "committed") {
						loseResponse = false;
						return { status: "unknown" as const };
					}
					return written;
				},
			};
			const bounds = {
				nameBytes: 32,
				payloadBytes: 64,
				attributeCount: 2,
				attributeBytes: 32,
				batchSize: 2,
				delayMs: 1000,
				leaseMs: 100,
				operationWindowMs: 10000,
				deliveryAttempts: 2,
				retainedMessages: 4,
				retainedReceipts: 20,
			};
			const hostOptions = {
				limits: bounds,
				maxInFlight: 2,
				timeoutMs: 5000,
				now: () => clock,
				authorize: () => true,
			};
			const firstQueue = createAtomicDurableQueue({
				store: lossy,
				limits: bounds,
				now: () => clock,
			});
			const firstHost = createDurableQueueWitHost(firstQueue, hostOptions);
			const operation = (n: number) => ({
				id: `v1.10000.abcdefghijklmn${String(n).padStart(2, "0")}`,
				expiresAtMs: 10000n,
			});
			const enqueue = {
				operation: operation(1),
				message: {
					idempotencyKey: "job",
					body: new Uint8Array([0, 255, 7]),
					attributes: [{ key: "kind", value: "job" }],
				},
			};
			expect(await firstHost.enqueue(enqueue)).toMatchObject({
				tag: "unknown",
			});
			const reopenedQueue = createAtomicDurableQueue({
				store: atomic,
				limits: bounds,
				now: () => clock,
			});
			const reopenedHost = createDurableQueueWitHost(
				reopenedQueue,
				hostOptions,
			);
			expect(await reopenedHost.enqueue(enqueue)).toEqual({
				tag: "committed",
				val: { messageId: "m1", idempotencyKey: "job" },
			});
			const delivery = await reopenedHost.dequeue({
				operation: operation(2),
				maxMessages: 1,
				visibilityTimeoutMs: 10n,
			});
			expect(delivery).toMatchObject({
				tag: "committed",
				val: [
					{ messageId: "m1", leaseId: "l1", body: new Uint8Array([0, 255, 7]) },
				],
			});
			clock = 1010;
			expect(
				await reopenedHost.dequeue({
					operation: operation(3),
					maxMessages: 1,
					visibilityTimeoutMs: 10n,
				}),
			).toMatchObject({
				tag: "committed",
				val: [{ messageId: "m1", leaseId: "l2" }],
			});
			expect(
				await reopenedHost.complete({
					operation: operation(4),
					messageId: "m1",
					leaseId: "l1",
				}),
			).toEqual({ tag: "rejected", val: "lease-lost" });
			expect(
				await reopenedHost.complete({
					operation: operation(5),
					messageId: "m1",
					leaseId: "l2",
				}),
			).toEqual({ tag: "committed", val: { messageId: "m1", leaseId: "l2" } });
		},
		30_000,
	);
	official(
		"maps and routes a durable queue through an Alchemy table in the official AWS Emulator",
		async () => {
			const endpoint = new URL(process.env.HOBO_ALCHEMY_AWS_ENDPOINT ?? "");
			if (
				endpoint.protocol !== "https:" ||
				!["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname)
			)
				throw Error("AWS Emulator endpoint must be HTTPS loopback");
			const caPath = process.env.HOBO_ALCHEMY_AWS_CA;
			if (!caPath) throw Error("AWS Emulator CA is required");
			const layer = Layer.mergeAll(
				environment(endpoint.origin, "kv"),
				NodeHttpClient.layerUndiciOptions({
					connect: { ca: await readFile(caPath), servername: "localhost" },
				}),
			);
			const { table: mapped } = await mappedDurableQueue();
			const table = await reconcileTable(mapped, layer);
			expect(table.partitionKey).toBe("pk");
			const grant = {
				tableName: table.tableName,
				accountId: "000000000000",
				partition: "aws",
				region: "us-east-1",
				resourceEpoch: `sha256:${"a".repeat(64)}`,
				grantEpoch: `sha256:${"b".repeat(64)}`,
				allow: ["get", "set", "delete"] as const,
			};
			const options = { grant, verify: () => true, layer };
			await createAwsDynamoKvStore(options).delete("queue-state");
			const atomic = createAwsQueueAtomicStore(options);
			const bounds = {
				nameBytes: 32,
				payloadBytes: 64,
				attributeCount: 2,
				attributeBytes: 32,
				batchSize: 2,
				delayMs: 1000,
				leaseMs: 100,
				operationWindowMs: 10000,
				deliveryAttempts: 2,
				retainedMessages: 4,
				retainedReceipts: 20,
			};
			let clock = 1000;
			const now = () => clock;
			let loseResponse = true;
			const lossy = {
				load: atomic.load,
				async compareAndSwap(revision: number, bytes: Uint8Array) {
					const result = await atomic.compareAndSwap(revision, bytes);
					if (loseResponse && result.status === "committed") {
						loseResponse = false;
						return { status: "unknown" as const };
					}
					return result;
				},
			};
			const hostOptions = {
				limits: bounds,
				maxInFlight: 2,
				timeoutMs: 5000,
				now,
				authorize: () => true,
			};
			const firstQueue = createAtomicDurableQueue({
				store: lossy,
				limits: bounds,
				now,
			});
			const first = createDurableQueueWitHost(firstQueue, hostOptions);
			const operation = (n: number) => ({
				id: `v1.10000.abcdefghijklmn${String(n).padStart(2, "0")}`,
				expiresAtMs: 10000n,
			});
			const request = {
				operation: operation(1),
				message: {
					idempotencyKey: "job",
					body: new Uint8Array([1, 2]),
					attributes: [],
				},
			};
			expect(await first.enqueue(request)).toMatchObject({ tag: "unknown" });
			loseResponse = true;
			expect(await firstQueue.compact()).toEqual({ status: "unknown" });
			const reopenedQueue = createAtomicDurableQueue({
				store: atomic,
				limits: bounds,
				now,
			});
			const reopened = createDurableQueueWitHost(reopenedQueue, hostOptions);
			expect(await reopened.enqueue(request)).toEqual({
				tag: "committed",
				val: { messageId: "m1", idempotencyKey: "job" },
			});
			expect(
				await reopened.dequeue({
					operation: operation(2),
					maxMessages: 1,
					visibilityTimeoutMs: 10n,
				}),
			).toMatchObject({
				tag: "committed",
				val: [{ messageId: "m1", leaseId: "l1", body: new Uint8Array([1, 2]) }],
			});
			clock = 1005;
			expect(await reopenedQueue.compact()).toEqual({
				status: "compacted",
				prunedReceipts: 0,
			});
			clock = 1010;
			expect(
				await reopened.dequeue({
					operation: operation(3),
					maxMessages: 1,
					visibilityTimeoutMs: 10n,
				}),
			).toMatchObject({
				tag: "committed",
				val: [{ messageId: "m1", leaseId: "l2" }],
			});
			expect(
				await reopened.complete({
					operation: operation(4),
					messageId: "m1",
					leaseId: "l1",
				}),
			).toEqual({ tag: "rejected", val: "lease-lost" });
			expect(
				await reopened.complete({
					operation: operation(5),
					messageId: "m1",
					leaseId: "l2",
				}),
			).toMatchObject({ tag: "committed" });

			let retained:
				| import("@hobo/runtime-core/atomic-durable-queue").DurableQueue
				| undefined;
			let authorized = true;
			const appDefinition = bindle("queue-app", (b) => {
				const jobs = b.queue().allow("enqueue");
				return {
					jobs,
					web: b
						.web((context) => async () => {
							retained = awsHttpBindings(context).queue("jobs");
							const result = await retained.enqueue({
								operation: {
									id: "v1.10000.abcdefghijklmn06",
									expiresAtMs: 10000,
								},
								message: {
									idempotencyKey: "app-job",
									body: new Uint8Array([3]),
									attributes: [],
								},
							});
							return Response.json(result);
						})
						.with(sessionReplay({ enabled: false }))
						.dependsOn(jobs),
				};
			});
			const selected = withAwsDynamoDurableQueue(appDefinition, { jobs: true });
			const environmentValues = { HOBO_RESOURCE_0: String(table.tableArn) };
			const source = defineAwsHttpSource({
				bindle: selected,
				applicationName: "web",
				environment: environmentValues,
				resolveStores: () => ({ jobs: reopenedQueue }),
				verifyBinding: (claim) =>
					authorized &&
					claim.kind === "queue" &&
					claim.grant.tableName === table.tableName,
			});
			const appResponse = await source.fetch(new Request("https://app.test"));
			expect(appResponse.status).toBe(200);
			expect(await appResponse.json()).toMatchObject({
				status: "committed",
				value: { idempotencyKey: "app-job" },
			});
			expect(retained).toBeDefined();
			expect(retained).not.toHaveProperty("confirmExhaustedExport");
			expect(retained).not.toHaveProperty("inspectExhausted");
			expect(retained).not.toHaveProperty("redriveExhausted");
			expect(retained).not.toHaveProperty("reclaimCompleted");
			expect(
				await retained?.enqueue({
					operation: { id: "v1.10000.abcdefghijklmn07", expiresAtMs: 10000 },
					message: {
						idempotencyKey: "late",
						body: new Uint8Array([4]),
						attributes: [],
					},
				}),
			).toMatchObject({ status: "unknown" });
			environmentValues.HOBO_RESOURCE_0 = "wrong-table";
			expect((await source.fetch(new Request("https://app.test"))).status).toBe(
				503,
			);
			environmentValues.HOBO_RESOURCE_0 = table.tableArn;
			authorized = false;
			expect((await source.fetch(new Request("https://app.test"))).status).toBe(
				503,
			);
			clock = 10000;
			expect(await reopenedQueue.reclaimCompleted()).toMatchObject({
				status: "reclaimed",
				reclaimedMessages: 1,
			});
			const afterReclamation = createAtomicDurableQueue({
				store: atomic,
				limits: bounds,
				now,
			});
			expect(
				await afterReclamation.enqueue({
					operation: { id: "v1.20000.abcdefghijklmn08", expiresAtMs: 20000 },
					message: {
						idempotencyKey: "job",
						body: new Uint8Array([1, 2]),
						attributes: [],
					},
				}),
			).toMatchObject({ status: "committed", value: { messageId: "m3" } });
			const appDelivery = {
				operation: { id: "v1.20000.abcdefghijklmn09", expiresAtMs: 20000 },
				maxMessages: 1,
				visibilityTimeoutMs: 10,
			};
			expect(await afterReclamation.dequeue(appDelivery)).toMatchObject({
				status: "committed",
				value: [{ messageId: "m2", deliveryAttempt: 1 }],
			});
			clock = 10010;
			expect(
				await afterReclamation.dequeue({
					...appDelivery,
					operation: { id: "v1.20000.abcdefghijklmn10", expiresAtMs: 20000 },
				}),
			).toMatchObject({
				status: "committed",
				value: [{ messageId: "m2", deliveryAttempt: 2 }],
			});
			clock = 20000;
			const inspection = await afterReclamation.inspectExhausted();
			expect(inspection).toMatchObject({
				status: "available",
				messages: [{ messageId: "m2", body: new Uint8Array([3]) }],
			});
			if (inspection.status !== "available")
				throw Error("inspection unavailable");
			expect(
				await afterReclamation.inspectExhausted({
					afterMessageId: "m1",
					revision: inspection.revision,
					observedAtMs: inspection.observedAtMs,
				}),
			).toMatchObject({
				status: "available",
				messages: [{ messageId: "m2" }],
				nextPage: null,
			});
			const redrive = {
				operation: { id: "v1.30000.abcdefghijklmn11", expiresAtMs: 30000 },
				messageId: "m2",
			};
			expect(await afterReclamation.redriveExhausted(redrive)).toMatchObject({
				status: "committed",
				value: { messageId: "m2" },
			});
			const afterRedrive = createAtomicDurableQueue({
				store: atomic,
				limits: bounds,
				now,
			});
			expect(await afterRedrive.redriveExhausted(redrive)).toMatchObject({
				status: "committed",
				value: { messageId: "m2" },
			});
			expect(
				await afterRedrive.dequeue({
					...appDelivery,
					operation: { id: "v1.30000.abcdefghijklmn12", expiresAtMs: 30000 },
				}),
			).toMatchObject({
				status: "committed",
				value: [{ messageId: "m2", deliveryAttempt: 1 }],
			});
			clock = 20010;
			expect(
				await afterRedrive.dequeue({
					...appDelivery,
					operation: { id: "v1.30000.abcdefghijklmn13", expiresAtMs: 30000 },
				}),
			).toMatchObject({
				status: "committed",
				value: [{ messageId: "m2", deliveryAttempt: 2 }],
			});
			clock = 30000;
			const inspected = await afterRedrive.inspectExhausted();
			if (inspected.status !== "available" || !inspected.messages[0])
				throw Error("missing exhausted message");
			const sqsLayer = Layer.mergeAll(
				environment(endpoint.origin, "queue"),
				NodeHttpClient.layerUndiciOptions({
					connect: { ca: await readFile(caPath), servername: "localhost" },
				}),
			);
			const target = await precreateQueue(
				(
					await mappedResources(
						false,
						false,
						false,
						false,
						`jobs${randomUUID().replaceAll("-", "")}`,
					)
				).queue,
				sqsLayer,
			);
			const exportedBody = `dead-letter:${randomUUID()}:${inspected.messages[0].messageId}`;
			const sent = await Effect.runPromise(
				SQS.sendMessage({
					QueueUrl: target.queueUrl,
					MessageBody: exportedBody,
				}).pipe(Effect.provide(sqsLayer)) as Effect.Effect<
					{ MessageId?: string },
					unknown,
					never
				>,
			);
			if (!sent.MessageId) throw Error("destination receipt unavailable");
			const received = await Effect.runPromise(
				SQS.receiveMessage({
					QueueUrl: target.queueUrl,
					MaxNumberOfMessages: 10,
				}).pipe(Effect.provide(sqsLayer)) as Effect.Effect<
					{ Messages?: { Body?: string }[] },
					unknown,
					never
				>,
			);
			expect(
				received.Messages?.some((message) => message.Body === exportedBody),
			).toBe(true);
			const confirmation = {
				operation: { id: "v1.40000.abcdefghijklmn14", expiresAtMs: 40000 },
				messageId: inspected.messages[0].messageId,
				expectedRevision: inspected.revision,
				exportReceipt: createHash("sha256")
					.update(sent.MessageId)
					.digest("hex")
					.slice(0, 32),
			};
			expect(
				await afterRedrive.confirmExhaustedExport(confirmation),
			).toMatchObject({ status: "committed", value: { messageId: "m2" } });
			expect(
				await afterRedrive.confirmExhaustedExport(confirmation),
			).toMatchObject({ status: "committed" });
			expect(await afterRedrive.inspectExhausted()).toMatchObject({
				status: "available",
				messages: [],
			});
		},
		30000,
	);

	official(
		"binds a HoBo HTTP handler to the mapped DynamoDB and S3 resources",
		async () => {
			const endpoint = new URL(process.env.HOBO_ALCHEMY_AWS_ENDPOINT ?? "");
			if (
				endpoint.protocol !== "https:" ||
				!["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname)
			)
				throw new Error("AWS Emulator endpoint must be HTTPS loopback");
			const caPath = process.env.HOBO_ALCHEMY_AWS_CA;
			if (!caPath) throw new Error("AWS Emulator CA is required");
			const ca = await readFile(caPath);
			const http = NodeHttpClient.layerUndiciOptions({
				connect: { ca, servername: "localhost" },
			});
			const bucketLayer = Layer.mergeAll(
				environment(endpoint.origin, "bucket"),
				http,
			);
			const tableLayer = Layer.mergeAll(
				environment(endpoint.origin, "kv"),
				http,
			);
			const mapped = await mappedResources(true, true, true);
			const bucket = await precreate(mapped.bucket, bucketLayer);
			const table = await reconcileTable(mapped.table, tableLayer);
			const epoch = `sha256:${"a".repeat(64)}`;
			const kvGrant = {
				tableName: table.tableName,
				accountId: "000000000000",
				partition: "aws",
				region: "us-east-1",
				resourceEpoch: epoch,
				grantEpoch: epoch,
			};
			const bucketGrant = {
				bucketName: bucket.bucketName,
				accountId: "000000000000",
				region: "us-east-1",
				resourceEpoch: epoch,
				grantEpoch: epoch,
			};
			const kvWriter = createAwsDynamoKvStore({
				grant: { ...kvGrant, allow: ["set"] },
				verify: () => true,
				layer: tableLayer,
			});
			const bucketWriter = createAwsS3Store({
				grant: { ...bucketGrant, allow: ["write"] },
				verify: () => true,
				layer: bucketLayer,
			});
			const body = new Uint8Array([4, 5]);
			const digest = `sha256:${createHash("sha256").update(body).digest("hex")}`;
			await kvWriter.set({ key: "app-key", value: new Uint8Array([1, 2]) });
			await bucketWriter.write({
				name: "app-object",
				contentType: "application/octet-stream",
				digest,
				size: body.length,
				body,
			});
			const kv = createAwsDynamoKvStore({
				grant: { ...kvGrant, allow: ["get"] },
				verify: () => true,
				layer: tableLayer,
			});
			const objectStore = createAwsS3Store({
				grant: { ...bucketGrant, allow: ["read"] },
				verify: () => true,
				layer: bucketLayer,
			});
			const handler = (context?: BindleRuntimeContext) => async () => {
				const resources = awsHttpBindings(context);
				const value = await resources.kvWit("sessions").get("app-key");
				if (value.tag !== "ok") throw new Error("key-value read denied");
				const object = await resources.bucketWit("objects").read("app-object");
				if (object.tag !== "ok") throw new Error("bucket read denied");
				return Response.json({
					value: [...(value.val ?? [])],
					body: [...(object.val?.body ?? [])],
				});
			};
			const neutral = bindle("shop", (b) => {
				const sessions = b.kv().allow("get");
				const objects = b.bucket().allow("read");
				return {
					sessions,
					objects,
					web: b
						.web(handler)
						.with(sessionReplay({ enabled: false }))
						.dependsOn(sessions, objects),
				};
			});
			const selected = withAwsS3(withAwsDynamoKv(neutral, { sessions: true }), {
				objects: true,
			});
			let authorized = true;
			const app = createAwsBindleApplication({
				bindle: selected,
				applicationName: "web",
				stores: { sessions: kv, objects: objectStore },
				verifyBinding: () => authorized,
			});
			const response = await app.fetch(new Request("https://app.test/"));
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({ value: [1, 2], body: [4, 5] });
			const source = defineAwsHttpSource({
				bindle: selected,
				applicationName: "web",
				environment: {
					HOBO_RESOURCE_0: bucket.bucketName,
					HOBO_RESOURCE_1: table.tableArn,
				},
				resolveStores: () => ({ sessions: kv, objects: objectStore }),
				verifyBinding: () => authorized,
			});
			const sourceResponse = await source.fetch(
				new Request("https://app.test/"),
			);
			expect(sourceResponse.status).toBe(200);
			expect(await sourceResponse.json()).toEqual({
				value: [1, 2],
				body: [4, 5],
			});
			const server = await startAwsHttpServer(source, "127.0.0.1:0");
			try {
				const httpResponse = await fetch(
					`http://127.0.0.1:${server.address.port}/`,
				);
				expect(httpResponse.status).toBe(200);
				expect(await httpResponse.json()).toEqual({
					value: [1, 2],
					body: [4, 5],
				});
			} finally {
				await server.close();
			}
			const uiDefinition = bindle("shop", (b) => {
				const sessions = b.kv().allow("get");
				const objects = b.bucket().allow("read");
				return {
					sessions,
					objects,
					panel: b
						.ui(handler)
						.with(sessionReplay({ enabled: false }))
						.dependsOn(sessions, objects),
				};
			});
			const uiSelected = withAwsS3(
				withAwsDynamoKv(uiDefinition, { sessions: true }),
				{ objects: true },
			);
			const ui = defineAwsHttpSource({
				bindle: uiSelected,
				applicationName: "panel",
				environment: {
					HOBO_RESOURCE_0: bucket.bucketName,
					HOBO_RESOURCE_1: table.tableArn,
				},
				resolveStores: () => ({ sessions: kv, objects: objectStore }),
				verifyBinding: () => authorized,
			});
			const uiResponse = await ui.fetch(new Request("https://app.test/"));
			expect(uiResponse.status).toBe(200);
			expect(await uiResponse.json()).toEqual({ value: [1, 2], body: [4, 5] });
			authorized = false;
			expect((await ui.fetch(new Request("https://app.test/"))).status).toBe(
				503,
			);
			expect(
				(await source.fetch(new Request("https://app.test/"))).status,
			).toBe(503);
			expect((await app.fetch(new Request("https://app.test/"))).status).toBe(
				503,
			);
		},
		30_000,
	);
});
