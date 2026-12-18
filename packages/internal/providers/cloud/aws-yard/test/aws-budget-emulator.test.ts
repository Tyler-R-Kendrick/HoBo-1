import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Api, ApiProvider } from "@alchemy.run/aws/ApiGatewayV2";
import {
	DeploymentStrategy,
	DeploymentStrategyProvider,
} from "@alchemy.run/aws/AppConfig";
import { UserPool, UserPoolProvider } from "@alchemy.run/aws/Cognito";
import * as Credentials from "@alchemy.run/aws/Credentials";
import { Table, TableProvider } from "@alchemy.run/aws/DynamoDB";
import * as Endpoint from "@alchemy.run/aws/Endpoint";
import { AWSEnvironment } from "@alchemy.run/aws/Environment";
import { Key, KeyProvider } from "@alchemy.run/aws/KMS";
import { Providers } from "@alchemy.run/aws/Providers";
import { Bucket, BucketProvider } from "@alchemy.run/aws/S3";
import { Topic, TopicProvider } from "@alchemy.run/aws/SNS";
import { create } from "@bufbuild/protobuf";
import { NodeHttpClient } from "@effect/platform-node";
import { awsPlugin, getAwsStore } from "@emulators/aws";
import { createServer } from "@emulators/core";
import {
	createAtomicDocumentEngine,
	createBindleDocumentRecordScope,
	encodeRecordKey,
	parseCanonicalRecord,
	parseDatasetSchema,
	upsertMutation,
} from "@hobo/data-core";
import {
	type AlchemyBindleMapping,
	alchemyTarget,
	createAlchemyIacProvider,
	type IacProgram,
	mapBindleToAlchemy,
} from "@hobo/iac-alchemy";
import { existingExternalConnection } from "@hobo/iac-alchemy/existing-connection";
import { createAtomicDurableQueue } from "@hobo/runtime-core/atomic-durable-queue";
import { inMemoryState, Stack } from "alchemy";
import * as Alchemist from "alchemy/Alchemist";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import { sessionReplay } from "../../../../core/bindles/src/session-replay.js";
import {
	BudgetLedgerSnapshotSchema,
	BudgetProviderAccountSchema,
	HostingPolicyProofSchema,
	IacTargetLiabilityEvidenceSchema,
	IacUnpricedPolicyProofSchema,
	IacUnpricedScopeProofSchema,
} from "../../../../economics/broker/src/_generated/yard_placement_pb.js";
import { hostingQuoteDigest } from "../../../../economics/broker/src/budget-authority.js";
import { createSqliteBudgetAdmissionAuthority } from "../../../../economics/broker/src/budget-sqlite.js";
import {
	createIacFinancialServices,
	type IacFinancialServicesOptions,
} from "../../../../economics/broker/src/iac-financial-services.js";
import type { IacUnpricedAuthorizationInput } from "../../../../economics/broker/src/iac-unpriced.js";
import { createDirectRoutePort } from "../../../../economics/dispatcher/src/iac-route.js";
import { createSqliteIacRouteAuthority } from "../../../../economics/dispatcher/src/iac-route-sqlite.js";
import {
	executeRankedIacTargets,
	rankIacTargets,
} from "../../../../economics/dispatcher/src/iac-target-routing.js";
import {
	createTargetPricingInventory,
	targetPricingUnavailable,
} from "../../../../economics/pricing/src/index.js";
import {
	makeScenario,
	perUnitCharge,
	usage,
	workload,
} from "../../../../economics/pricing/test/fixtures.js";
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
import { awsHttpBindings } from "../src/aws-http-runtime.js";
import { defineAwsHttpSource } from "../src/aws-http-source.js";
import { createAwsNotificationPublisher } from "../src/aws-notification.js";
import {
	awsSnsNotificationMappers,
	withAwsSnsNotification,
} from "../src/aws-notification-mapper.js";
import { createAwsQueueAtomicStore } from "../src/aws-queue-atomic-store.js";
import {
	awsDynamoDurableQueueMappers,
	withAwsDynamoDurableQueue,
} from "../src/aws-queue-mapper.js";
import {
	awsRolloutStrategyMappers,
	withAwsRolloutStrategies,
} from "../src/aws-rollout-strategy.js";
import {
	awsDynamoDurableTopicBusMappers,
	withAwsDynamoDurableTopicBus,
} from "../src/aws-topic-bus-mapper.js";
import { testStateOwnership } from "./route-fixture.js";

const NOW = "2026-01-02T00:00:00Z";
const END = "2026-01-31T23:59:59Z";
const DIGEST = `sha256:${"a".repeat(64)}`;
const program: IacProgram = {
	programId: "run-1",
	deploymentId: "deployment-a",
	resourceId: "application",
	provider: "sandbox",
	driver: "external",
	action: "apply",
	stackName: "Demo",
	operationGeneration: "generation-1",
};
let directory = "";
let previousHome: string | undefined;
let previousTelemetry: string | undefined;

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "hobo-alchemy-budget-"));
	previousHome = process.env.ALCHEMY_HOME;
	previousTelemetry = process.env.ALCHEMY_TELEMETRY_DISABLED;
	process.env.ALCHEMY_HOME = join(directory, "auth");
	process.env.ALCHEMY_TELEMETRY_DISABLED = "1";
});
afterEach(() => {
	if (previousHome === undefined) delete process.env.ALCHEMY_HOME;
	else process.env.ALCHEMY_HOME = previousHome;
	if (previousTelemetry === undefined)
		delete process.env.ALCHEMY_TELEMETRY_DISABLED;
	else process.env.ALCHEMY_TELEMETRY_DISABLED = previousTelemetry;
	rmSync(directory, { recursive: true, force: true });
});

function fixture(
	withPricing: boolean,
	allowUnpriced = false,
	official = false,
	resource:
		| "external"
		| "bucket"
		| "queue"
		| "topic-bus"
		| "document"
		| "auth"
		| "notify"
		| "websocket"
		| "rollout"
		| "crypto" = "bucket",
	completePricing = true,
	documentName = "documents",
	pricingTerms = { unitPrice: "0.25", maximumMicros: 1_500_000 },
) {
	const server = createServer(awsPlugin, { baseUrl: "http://localhost:4566" });
	const credentials = {
		accessKeyId: Redacted.make("local"),
		secretAccessKey: Redacted.make("local"),
	};
	let effects = 0;
	const mutationTargets: string[] = [];
	const mutationRequests: string[] = [];
	const createdTables: string[] = [];
	const createdTopics: string[] = [];
	let liabilityRequests = 0;
	const exposuresAtEffects: { reservedMicros: number; unbounded: number }[] =
		[];
	const recordEffect = () => {
		effects++;
		const snapshot = authority.read(NOW);
		exposuresAtEffects.push({
			reservedMicros: snapshot.reservedMicros,
			unbounded: snapshot.unboundedExposureCount,
		});
	};
	const officialEndpoint = official
		? new URL(
				(resource === "crypto"
					? process.env.HOBO_ALCHEMY_KMS_EMULATOR
					: process.env.HOBO_ALCHEMY_AWS_ENDPOINT) ?? "",
			)
		: undefined;
	if (
		officialEndpoint &&
		(officialEndpoint.protocol !==
			(resource === "crypto" ? "http:" : "https:") ||
			!["localhost", "127.0.0.1", "[::1]"].includes(officialEndpoint.hostname))
	)
		throw new Error("expected HTTPS loopback");
	const caPath = process.env.HOBO_ALCHEMY_AWS_CA;
	if (official && resource !== "crypto" && !caPath)
		throw new Error("AWS Emulator CA is required");
	const ca =
		caPath && official && resource !== "crypto"
			? readFileSync(caPath)
			: undefined;
	const observedHttp = Layer.effect(
		HttpClient.HttpClient,
		Effect.map(
			HttpClient.HttpClient,
			HttpClient.tapRequest((req) =>
				Effect.sync(() => {
					const action =
						req.body._tag === "Uint8Array"
							? new URLSearchParams(
									new TextDecoder().decode(req.body.body),
								).get("Action")
							: null;
					const target = req.headers["x-amz-target"] ?? action;
					if (
						req.method !== "GET" &&
						req.method !== "HEAD" &&
						![
							"DynamoDB_20120810.DescribeTable",
							"AWSCognitoIdentityProviderService.ListUserPools",
							"AWSCognitoIdentityProviderService.DescribeUserPool",
							"AWSCognitoIdentityProviderService.ListTagsForResource",
							"ListTopics",
							"GetTopicAttributes",
							"ListTagsForResource",
							"TrentService.ListKeys",
							"TrentService.DescribeKey",
							"TrentService.GetKeyPolicy",
							"TrentService.GetKeyRotationStatus",
							"TrentService.ListResourceTags",
						].includes(target ?? "")
					) {
						mutationTargets.push(target ?? "");
						mutationRequests.push(`${req.method} ${new URL(req.url).pathname}`);
						if (target === "CreateTopic") {
							if (req.body._tag !== "Uint8Array")
								throw Error("expected topic request body");
							const name = new URLSearchParams(
								new TextDecoder().decode(req.body.body),
							).get("Name");
							if (!name) throw Error("topic name missing");
							createdTopics.push(name);
						}
						if (
							req.headers["x-amz-target"] === "DynamoDB_20120810.CreateTable"
						) {
							if (req.body._tag !== "Uint8Array")
								throw Error("expected table request body");
							const body: { TableName?: string } = JSON.parse(
								new TextDecoder().decode(req.body.body),
							);
							if (!body.TableName) throw Error("table name missing");
							createdTables.push(body.TableName);
						}
						recordEffect();
					}
				}),
			),
		),
	).pipe(
		Layer.provide(
			NodeHttpClient.layerUndiciOptions({
				connect: { ca, servername: "localhost" },
			}),
		),
	);
	const fetchLayers = official
		? observedHttp
		: Layer.mergeAll(
				FetchHttpClient.layer,
				Layer.succeed(FetchHttpClient.Fetch, (url, init) => {
					if (init?.method !== "GET" && init?.method !== "HEAD") {
						recordEffect();
					}
					return server.app.fetch(new Request(url, init));
				}),
			);
	const awsLayers = Layer.mergeAll(
		Endpoint.of(officialEndpoint?.origin ?? "http://localhost:4566"),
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
		fetchLayers,
	);
	const external = existingExternalConnection("Example.ExternalBucket", {
		timeoutMs: 3000,
		verify: (claim) =>
			claim.bindleName === "shop" &&
			claim.resourceName === "objects" &&
			claim.configuration.endpoints?.s3 ===
				"http://localhost:4566/existing-bucket",
		check: Effect.tryPromise(async () => {
			recordEffect();
			const response = await server.app.fetch(
				new Request("http://localhost:4566/existing-bucket", {
					method: "HEAD",
				}),
			);
			if (!response.ok) throw new Error("external bucket unavailable");
		}),
	});
	const definition =
		resource === "rollout"
			? mapBindleToAlchemy(
					withAwsRolloutStrategies(
						bindle("shop", (b) => ({ objects: b.rollout() })),
						{ objects: true },
					),
					awsRolloutStrategyMappers({
						durationMinutes: 20,
						growthPercent: 25,
						bakeMinutes: 5,
					}),
					{ assessRequirements: () => ({ status: "supported" }) },
				)
			: resource === "crypto"
				? mapBindleToAlchemy(
						withAwsKmsCryptography(
							bindle("shop", (b) => ({
								objects: b.crypto().allow("encrypt", "decrypt"),
							})),
							{ objects: true },
						),
						awsKmsCryptographyMappers(),
						{ assessRequirements: () => ({ status: "supported" }) },
					)
				: resource === "websocket"
					? mapBindleToAlchemy(
							bindle("shop", (b) => ({
								objects: b.websocket().with(sessionReplay({ enabled: false })),
							})),
							awsBindleMappers(),
							{ assessRequirements: () => ({ status: "supported" }) },
						)
					: resource === "notify"
						? mapBindleToAlchemy(
								withAwsSnsNotification(
									bindle("shop", (b) => ({
										objects: b.notify().allow("send"),
									})),
									{ objects: true },
								),
								awsSnsNotificationMappers(),
								{ assessRequirements: () => ({ status: "supported" }) },
							)
						: resource === "auth"
							? mapBindleToAlchemy(
									bindle("shop", (b) => ({ objects: b.auth() })),
									awsBindleMappers(),
									{ assessRequirements: () => ({ status: "supported" }) },
								)
							: resource === "document"
								? mapBindleToAlchemy(
										withAwsDynamoDocumentTable(
											bindle("shop", (b) => ({
												[documentName]: b.data().allow("read", "write"),
											})),
											{ [documentName]: true },
										),
										awsDynamoDocumentTableMappers(),
										{ assessRequirements: () => ({ status: "supported" }) },
									)
								: resource === "topic-bus"
									? mapBindleToAlchemy(
											withAwsDynamoDurableTopicBus(
												bindle("shop", (b) => ({
													objects: b.topic().allow("publish", "subscribe"),
													zdead: b.topic().allow("publish"),
												})),
												["objects", "zdead"],
											),
											awsDynamoDurableTopicBusMappers(["objects", "zdead"]),
											{ assessRequirements: () => ({ status: "supported" }) },
										)
									: resource === "queue"
										? mapBindleToAlchemy(
												withAwsDynamoDurableQueue(
													bindle("shop", (b) => ({
														objects: b.queue().allow("enqueue", "dequeue"),
													})),
													{ objects: true },
												),
												awsDynamoDurableQueueMappers(),
												{ assessRequirements: () => ({ status: "supported" }) },
											)
										: mapBindleToAlchemy(
												bindle("shop", (b) => ({ objects: b.bucket() })),
												awsBindleMappers(),
												{ assessRequirements: () => ({ status: "supported" }) },
											);
	const selectedDefinition: Effect.Effect<
		AlchemyBindleMapping,
		never,
		| Effect.Services<typeof definition>
		| Effect.Services<ReturnType<typeof external.mapping.build>>
	> =
		resource === "external"
			? mapBindleToAlchemy(
					bindle("shop", (b) => ({
						objects: b.external({
							endpoints: { s3: "http://localhost:4566/existing-bucket" },
						}),
					})),
					{ external: external.mapping },
					{ assessRequirements: () => ({ status: "supported" }) },
				)
			: definition;
	const stack = Stack(
		"Demo",
		{
			providers: Layer.merge(
				external.providers(),
				Layer.effect(
					Providers,
					Provider.collection([
						Bucket,
						Table,
						UserPool,
						Topic,
						Api,
						Key,
						DeploymentStrategy,
					]),
				).pipe(
					Layer.provideMerge(BucketProvider()),
					Layer.provideMerge(TableProvider()),
					Layer.provideMerge(UserPoolProvider()),
					Layer.provideMerge(TopicProvider()),
					Layer.provideMerge(ApiProvider()),
					Layer.provideMerge(KeyProvider()),
					Layer.provideMerge(DeploymentStrategyProvider()),
					Layer.provideMerge(awsLayers),
				),
			),
			state: inMemoryState(),
		},
		selectedDefinition.pipe(
			Effect.map((mapped) => {
				if (resource === "notify") {
					const topic = mapped.primary.objects;
					if (!topic || topic.Type !== Topic.Type)
						throw new Error("mapped SNS topic missing");
					return { topicArn: (topic as Topic).topicArn };
				}
				if (resource !== "crypto") return {};
				const key = mapped.primary.objects;
				if (!key || key.Type !== Key.Type)
					throw new Error("mapped KMS key missing");
				const mappedKey = key as Key;
				return { keyId: mappedKey.keyId, keyArn: mappedKey.keyArn };
			}),
		),
	);

	const authorityOptions: Parameters<
		typeof createSqliteBudgetAdmissionAuthority
	>[0] = {
		path: join(directory, "budget.sqlite"),
		now: () => NOW,
		iacPricedSettlementTrust: { verify: () => false },
		unpricedScopeTrust: {
			verify: (proof) => proof.signature === "scope-signature",
			isCurrent: (proof) => proof.signature === "scope-signature",
			settlement: () => false,
		},
		snapshot: create(BudgetLedgerSnapshotSchema, {
			identity: {
				tenantId: "tenant-a",
				budgetId: "hosting",
				periodId: "2026-01",
				policyRevision: "r1",
			},
			limitMicros: 3_000_000,
			observedAt: "2026-01-01T00:00:00Z",
			validUntil: END,
			providerAccounts: [
				create(BudgetProviderAccountSchema, {
					providerAccountId: "account-a",
					limitMicros: 3_000_000,
				}),
			],
		}),
	};
	const authority = createSqliteBudgetAdmissionAuthority(authorityOptions);
	const scenario = makeScenario({
		charges: [perUnitCharge("runtime", "minute", pricingTerms.unitPrice)],
		candidate: [workload("agreement-a", [usage("minute", "4", "minute")])],
	});
	const authorizeUnpriced = (input: IacUnpricedAuthorizationInput) => ({
		gate: { effect: "allow" as const, reasons: [], events: [] },
		proof: create(IacUnpricedPolicyProofSchema, {
			requestDigest: input.requestDigest,
			inventoryHash: input.inventoryHash,
			identity: input.identity,
			policyHash: "policy:1",
			effect: "allow",
			evidenceRef: "unpriced-approval:1",
			obligationsSatisfied: true,
			observedAt: "2026-01-01T00:00:00Z",
			validUntil: END,
		}),
		scopeProof: create(IacUnpricedScopeProofSchema, {
			identity: input.identity,
			providerAccountIds: ["account-a"],
			authorityRef: "scope-authority",
			evidenceRef: "exclusive:1",
			ownershipEpoch: "epoch:1",
			observedAt: "2026-01-01T00:00:00Z",
			exclusiveUntilSettled: true,
			noSharedEntitlements: true,
			signature: "scope-signature",
		}),
	});
	const financialOptions: IacFinancialServicesOptions = {
		authority,
		now: () => NOW,
		verifyLiability: () => true,
		issueLiability: ({ inventory, priced }) => {
			liabilityRequests++;
			return create(IacTargetLiabilityEvidenceSchema, {
				evidenceRef: "bound:1",
				targetId: inventory.targetId,
				tenantId: inventory.tenantId,
				planDigest: inventory.planDigest,
				inventoryHash: priced.inventoryHash,
				modelHash: priced.modelHash,
				quoteHash: priced.quote.quoteHash,
				maximumMicrosExact: BigInt(pricingTerms.maximumMicros),
				observedAt: "2026-01-01T00:00:00Z",
				validUntil: END,
				providerAccounts: [
					{
						providerAccountId: "account-a",
						liabilityMicros: pricingTerms.maximumMicros,
					},
				],
			});
		},
		authorize: ({ requestDigest, quote, identity }) => ({
			gate: { effect: "allow", reasons: [], events: [] },
			proof: create(HostingPolicyProofSchema, {
				requestDigest,
				quoteId: quote.quoteId,
				quoteDigest: hostingQuoteDigest(quote),
				identity,
				effect: "allow",
				policyHash: "policy:1",
				evidenceRef: "gate:1",
				obligationsSatisfied: true,
			}),
		}),
	};
	const configuredOptions: IacFinancialServicesOptions = allowUnpriced
		? { ...financialOptions, unpriced: { authorize: authorizeUnpriced } }
		: financialOptions;
	const financial = createIacFinancialServices(
		withPricing
			? {
					...configuredOptions,
					pricing: {
						modelId: "terms",
						revision: "1",
						scenario,
						bindings: completePricing
							? [
									{
										resourceId:
											resource === "document" ? documentName : "objects",
										candidateIndex: 0,
									},
								]
							: [],
					},
				}
			: configuredOptions,
	);
	const routeAuthority = createSqliteIacRouteAuthority({
		path: join(directory, "route.sqlite"),
		verifyOperation: () => true,
	});
	const route = createDirectRoutePort({
		authority: routeAuthority,
		hashInventory: (plan: Parameters<typeof financial.assess>[0]) => {
			const hash = financial.assess(plan).inventoryHash;
			if (!hash) throw new Error("inventory hash missing");
			return hash;
		},
	});
	const resourceType =
		resource === "rollout"
			? DeploymentStrategy.Type
			: resource === "external"
				? "Example.ExternalBucket"
				: resource === "crypto"
					? Key.Type
					: resource === "websocket"
						? Api.Type
						: resource === "notify"
							? Topic.Type
							: resource === "queue" ||
									resource === "topic-bus" ||
									resource === "document"
								? Table.Type
								: resource === "auth"
									? UserPool.Type
									: Bucket.Type;
	const provider = createAlchemyIacProvider({
		stack,
		target: alchemyTarget({
			targetId: "yard-a",
			tenantId: "tenant-a",
			stackName: "Demo",
			stage: "test",
			programResourceId: "application",
			sourceDigest: DIGEST,
			inventoryEvidenceRef: "inventory:1",
			resources: [
				{
					resourceId: resource === "document" ? documentName : "objects",
					resourceType,
					providerId: "sandbox",
					providerAccountRef: "account-a",
					productId: "sandbox",
				},
			],
		}),
		stateOwnership: testStateOwnership,
		runtimeLayer: Alchemist.layer(),
		runtimeDirectory: join(directory, "runtime"),
		route,
		resolveRoute: ({ requestId, operation }) => ({
			requestId:
				requestId ??
				(operation === "destroy" ? "destroy-request" : "request-1"),
			operation: {
				operationId: `sha256:${(operation === "destroy" ? "e" : "f").repeat(64)}`,
				authorization: "host:proof",
			},
		}),
		composite: {
			proofRef: "host:fixture",
			environmentDigest: `sha256:${"e".repeat(64)}`,
			mutableResourceTypes: [resourceType],
			sourceRequirements: [],
			verifyEnvironment: () => true,
			verifyPlan: ({ scope, effects, sourceClaims }) =>
				scope.length === 1 && effects.length === 0 && sourceClaims.length === 0,
		},
		financial,
	});
	return {
		provider,
		authority,
		routeAuthority,
		scenario,
		reopenAuthority: () =>
			createSqliteBudgetAdmissionAuthority(authorityOptions),
		effects: () => effects,
		mutationTargets: () => mutationTargets,
		mutationRequests: () => mutationRequests,
		createdTables: () => createdTables,
		createdTopics: () => createdTopics,
		awsLayers,
		exposuresAtEffects: () => exposuresAtEffects,
		liabilityRequests: () => liabilityRequests,
		server,
	};
}

const official = process.env.HOBO_ALCHEMY_AWS_EMULATOR === "1" ? it : it.skip;
const moto = process.env.HOBO_ALCHEMY_KMS_EMULATOR ? it : it.skip;

type BudgetFixture = ReturnType<typeof fixture>;
function budgetCase(
	name: string,
	setup: () => BudgetFixture,
	exercise: (fixture: BudgetFixture) => Promise<void>,
) {
	official(
		name,
		async () => {
			const f = setup();
			try {
				await exercise(f);
			} finally {
				f.authority.close();
				f.routeAuthority.close();
			}
		},
		30_000,
	);
}
async function expectIncompleteTarget(f: BudgetFixture) {
	const assessment = await f.provider.assessPricing(program);
	expect(assessment).toMatchObject({
		admissionPath: {
			kind: "unavailable",
			code: "TARGET_PRICING_INCOMPLETE",
		},
		budget: { evaluation: "not-evaluated", reservation: "not-created" },
	});
	await expect(f.provider.apply(program)).rejects.toMatchObject({
		code: "TARGET_PRICING_INCOMPLETE",
	});
	expect(f.effects()).toBe(0);
	expect(f.authority.read(NOW).unboundedExposureCount).toBe(0);
}
async function expectUnpricedAdmission(f: BudgetFixture) {
	await f.provider.assessPricing(program);
	const result = await f.provider.applyWithAdmission(program, "request-1");
	expect(result.admission).toMatchObject({
		status: "admitted",
		budget: { evaluation: "bypassed", reservation: "held" },
	});
	expect(f.exposuresAtEffects()).not.toHaveLength(0);
	expect(f.mutationTargets()).toContain("DynamoDB_20120810.CreateTable");
	expect(
		f
			.exposuresAtEffects()
			.every((entry) => entry.reservedMicros === 0 && entry.unbounded === 1),
	).toBe(true);
	expect(f.liabilityRequests()).toBe(0);
}
async function expectMissingPrice(f: BudgetFixture) {
	const assessment = await f.provider.assessPricing(program);
	expect(assessment).toMatchObject({
		pricing: { state: { case: "unavailable" } },
		budget: { evaluation: "not-evaluated", reservation: "not-created" },
	});
	await expect(f.provider.apply(program)).rejects.toMatchObject({
		code: "PRICING_MODEL_UNAVAILABLE",
	});
	expect(f.effects()).toBe(0);
	expect(f.authority.read(NOW).unboundedExposureCount).toBe(0);
}
describe("budget routing for an Alchemy AWS bucket", () => {
	async function pricedSelection(
		f: ReturnType<typeof fixture>,
		expectZero = false,
	) {
		const assessment = await f.provider.assessPricing(program);
		if (
			assessment.pricing.state.case !== "model" ||
			!assessment.pricing.state.value.scenario
		)
			throw new Error("pricing missing");
		const { action, at, horizon } = assessment.pricing.state.value.scenario;
		const ranking = rankIacTargets({
			tenantId: "tenant-a",
			workloadRef: "workload:1",
			action,
			at,
			horizon,
			candidates: [
				{
					workloadRef: "workload:1",
					inventory: assessment.inventory,
					pricing: assessment.pricing,
				},
			],
		});
		const selected = ranking.ranking[0];
		if (!selected) throw new Error("ranking missing");
		if (expectZero) expect(selected.incrementalBilled.decimal).toBe("0");
		const { targetId, inventoryHash, modelHash, quoteHash } = selected;
		return {
			kind: "priced" as const,
			targetId,
			inventoryHash,
			modelHash,
			quoteHash,
		};
	}
	it.each([
		{
			priced: true,
			unpriced: false,
			budgetEvaluation: "allowed",
			expected: { reservedMicros: 1_500_000, unbounded: 0 },
		},
		{
			priced: false,
			unpriced: true,
			budgetEvaluation: "bypassed",
			expected: { reservedMicros: 0, unbounded: 1 },
		},
	])(
		"admits an external emulator bucket before checking it: $priced",
		async ({ priced, unpriced, budgetEvaluation, expected }) => {
			const f = fixture(priced, unpriced, false, "external");
			try {
				expect(
					(
						await f.server.app.fetch(
							new Request("http://localhost:4566/existing-bucket", {
								method: "PUT",
							}),
						)
					).status,
				).toBe(200);
				const selected = priced ? await pricedSelection(f) : undefined;
				if (!priced) await f.provider.assessPricing(program);
				expect(f.effects()).toBe(0);
				const result = await f.provider.applyWithAdmission(
					program,
					"request-1",
					selected,
				);
				expect(result.admission).toMatchObject({
					status: "admitted",
					budget: { evaluation: budgetEvaluation, reservation: "held" },
				});
				expect(f.effects()).toBe(1);
				expect(f.exposuresAtEffects()).toEqual([expected]);
			} finally {
				f.authority.close();
				f.routeAuthority.close();
			}
		},
	);
	it("refuses an unpriced external emulator bucket before checking it", async () => {
		const f = fixture(false, false, false, "external");
		try {
			await f.provider.assessPricing(program);
			await expect(f.provider.apply(program)).rejects.toMatchObject({
				code: "PRICING_MODEL_UNAVAILABLE",
			});
			expect(f.effects()).toBe(0);
		} finally {
			f.authority.close();
			f.routeAuthority.close();
		}
	});
	it.each([
		{
			priced: true,
			unpriced: false,
			expected: { reservedMicros: 1_500_000, unbounded: 0 },
		},
		{
			priced: false,
			unpriced: true,
			expected: { reservedMicros: 0, unbounded: 1 },
		},
	])(
		"retains admission when an external emulator check fails: $priced",
		async ({ priced, unpriced, expected }) => {
			const f = fixture(priced, unpriced, false, "external");
			try {
				const selected = priced ? await pricedSelection(f) : undefined;
				if (!priced) await f.provider.assessPricing(program);
				await expect(
					f.provider.applyWithAdmission(program, "request-1", selected),
				).rejects.toMatchObject({ code: "APPLY_OUTCOME_UNKNOWN" });
				expect(f.exposuresAtEffects()).toEqual([expected]);
				const snapshot = f.authority.read(NOW);
				expect({
					reservedMicros: snapshot.reservedMicros,
					unbounded: snapshot.unboundedExposureCount,
				}).toEqual(expected);
			} finally {
				f.authority.close();
				f.routeAuthority.close();
			}
		},
	);
	budgetCase(
		"does not reuse deployment pricing to destroy a mapped AWS bucket",
		() => fixture(true, false, true),
		async (f) => {
			const selected = await pricedSelection(f);
			await f.provider.applyWithAdmission(program, "deploy-request", selected);
			const effectsBeforeDestroy = f.effects();
			expect(effectsBeforeDestroy).toBeGreaterThan(0);
			const destroy = {
				...program,
				action: "destroy" as const,
				operationGeneration: "generation-destroy",
			};
			await f.provider.preview(destroy);
			await expect(f.provider.destroy(destroy)).rejects.toMatchObject({
				code: "PRICING_MODEL_UNAVAILABLE",
			});
			expect(f.effects()).toBe(effectsBeforeDestroy);
			expect(f.authority.read(NOW)).toMatchObject({
				reservedMicros: 1_500_000,
				unboundedExposureCount: 0,
			});
		},
	);
	budgetCase(
		"refuses an unpriced destroy while a bounded reservation remains",
		() => fixture(true, true, true),
		async (f) => {
			const selected = await pricedSelection(f);
			await f.provider.applyWithAdmission(program, "deploy-request", selected);
			const effectsBeforeDestroy = f.effects();
			const destroy = {
				...program,
				action: "destroy" as const,
				operationGeneration: "generation-destroy",
			};
			await f.provider.preview(destroy);
			await expect(f.provider.destroy(destroy)).rejects.toMatchObject({
				code: "budget.bounded-exposure",
			});
			expect(f.effects()).toBe(effectsBeforeDestroy);
			expect(f.authority.read(NOW)).toMatchObject({
				reservedMicros: 1_500_000,
				unboundedExposureCount: 0,
			});
		},
	);
	budgetCase(
		"records exposure before an authorized unpriced destroy",
		() => fixture(false, true, true),
		async (f) => {
			await f.provider.assessPricing(program);
			await f.provider.applyWithAdmission(program, "deploy-request");
			const effectsBeforeDestroy = f.effects();
			expect(f.authority.read(NOW).unboundedExposureCount).toBe(1);
			const destroy = {
				...program,
				action: "destroy" as const,
				operationGeneration: "generation-destroy",
			};
			await f.provider.preview(destroy);
			await f.provider.destroy(destroy);
			const exposure = f.exposuresAtEffects().slice(effectsBeforeDestroy);
			expect(exposure.length).toBeGreaterThan(0);
			expect(exposure.every((entry) => entry.unbounded === 2)).toBe(true);
			expect(
				f
					.mutationRequests()
					.slice(effectsBeforeDestroy)
					.some((request) => request.startsWith("DELETE ")),
			).toBe(true);
			expect(f.authority.read(NOW).unboundedExposureCount).toBe(2);
		},
	);
	official(
		"reserves supplied pricing before creating and using a mapped document table",
		async () => {
			const f = fixture(true, false, true, "document");
			try {
				const selected = await pricedSelection(f);
				expect(f.effects()).toBe(0);
				const result = await f.provider.applyWithAdmission(
					program,
					"request-1",
					selected,
				);
				expect(result.admission).toMatchObject({
					status: "admitted",
					budget: { evaluation: "allowed", reservation: "held" },
				});
				expect(f.mutationTargets()).toContain("DynamoDB_20120810.CreateTable");
				expect(
					f
						.exposuresAtEffects()
						.every(
							(entry) =>
								entry.reservedMicros === 1_500_000 && entry.unbounded === 0,
						),
				).toBe(true);
				const [tableName] = f.createdTables();
				if (!tableName || f.createdTables().length !== 1)
					throw Error("expected the admitted document table");
				const executor = createAwsDynamoDocumentExecutor({
					grant: {
						tableName,
						accountId: "000000000000",
						partition: "aws",
						region: "us-east-1",
						resourceEpoch: `sha256:${"a".repeat(64)}`,
						grantEpoch: `sha256:${"b".repeat(64)}`,
						allow: ["get", "set", "delete"],
					},
					verify: () => true,
					layer: f.awsLayers,
				});
				const engine = createAtomicDocumentEngine(executor);
				const schema = parseDatasetSchema({
					name: "orders",
					version: 1,
					fields: [{ name: "id", type: "string", nullable: false }],
					keyFields: ["id"],
					open: false,
				});
				await engine.datasets.ensureDataset(schema);
				const app = bindle("shop", (b) => {
					const documents = b.data().allow("read", "write");
					return { documents, web: b.web().dependsOn(documents) };
				});
				const scoped = createBindleDocumentRecordScope(
					{
						bindleName: app.name,
						applicationName: "web",
						resources: app.resources,
						edges: app.edges,
					},
					"documents",
					engine.records,
					(claim) =>
						claim.bindleName === "shop" &&
						claim.port === engine.records &&
						claim.request.dataset === "orders" &&
						claim.request.keys.every((entry) => entry.tenant === "tenant-a"),
				);
				const record = parseCanonicalRecord(schema, { id: "order-1" });
				const key = encodeRecordKey(schema, record);
				await scoped.records.write({
					dataset: "orders",
					mutations: [upsertMutation("tenant-a", key, record)],
				});
				expect(
					await scoped.records.read({
						dataset: "orders",
						tenant: "tenant-a",
						key,
					}),
				).toEqual(record);
				expect(f.authority.read(NOW).reservedMicros).toBe(1_500_000);
			} finally {
				f.authority.close();
				f.routeAuthority.close();
			}
		},
		30_000,
	);
	budgetCase(
		"blocks a document table without pricing before any AWS Emulator mutation",
		() => fixture(false, false, true, "document"),
		async (f) => {
			const assessment = await f.provider.assessPricing(program);
			expect(assessment).toMatchObject({
				pricing: { state: { case: "unavailable" } },
				budget: { evaluation: "not-evaluated", reservation: "not-created" },
			});
			await expect(f.provider.apply(program)).rejects.toMatchObject({
				code: "PRICING_MODEL_UNAVAILABLE",
			});
			expect(f.effects()).toBe(0);
		},
	);
	budgetCase(
		"rejects incomplete document table pricing even when unpriced use is authorized",
		() => fixture(true, true, true, "document", false),
		expectIncompleteTarget,
	);
	budgetCase(
		"records unbounded exposure before an explicitly authorized unpriced document table",
		() => fixture(false, true, true, "document", true, "unpriced_documents"),
		expectUnpricedAdmission,
	);
	budgetCase(
		"reserves supplied pricing before a successful AWS Emulator apply",
		() => fixture(true, false, true),
		async (f) => {
			const selected = await pricedSelection(f);
			expect(f.effects()).toBe(0);
			const result = await f.provider.applyWithAdmission(
				program,
				"request-1",
				selected,
			);
			expect(result.admission).toMatchObject({
				status: "admitted",
				budget: { evaluation: "allowed", reservation: "held" },
			});
			expect(f.effects()).toBeGreaterThan(0);
			expect(f.exposuresAtEffects()).not.toHaveLength(0);
			expect(
				f
					.exposuresAtEffects()
					.every(
						(entry) =>
							entry.reservedMicros === 1_500_000 && entry.unbounded === 0,
					),
			).toBe(true);
			expect(f.authority.read(NOW).reservedMicros).toBe(1_500_000);
		},
	);
	budgetCase(
		"evaluates the budget for a zero-price, zero-liability AWS apply",
		() =>
			fixture(true, false, true, "bucket", true, "documents", {
				unitPrice: "0",
				maximumMicros: 0,
			}),
		async (f) => {
			const selected = await pricedSelection(f, true);
			expect(f.effects()).toBe(0);
			const result = await f.provider.applyWithAdmission(
				program,
				"request-zero",
				selected,
			);
			expect(result.admission).toMatchObject({
				status: "admitted",
				budget: { evaluation: "allowed", reservation: "held" },
			});
			expect(f.exposuresAtEffects()).not.toHaveLength(0);
			expect(
				f
					.exposuresAtEffects()
					.every(
						(entry) => entry.reservedMicros === 0 && entry.unbounded === 0,
					),
			).toBe(true);
			expect(f.authority.read(NOW)).toMatchObject({
				reservedMicros: 0,
				unboundedExposureCount: 0,
			});
		},
	);
	official(
		"admits a priced mapped queue before provisioning its DynamoDB table",
		async () => {
			const f = fixture(true, false, true, "queue");
			try {
				const selected = await pricedSelection(f);
				expect(f.effects()).toBe(0);
				const result = await f.provider.applyWithAdmission(
					program,
					"request-1",
					selected,
				);
				expect(result.admission).toMatchObject({
					status: "admitted",
					budget: { evaluation: "allowed", reservation: "held" },
				});
				expect(f.exposuresAtEffects()).not.toHaveLength(0);
				expect(f.mutationTargets()).toContain("DynamoDB_20120810.CreateTable");
				expect(
					f
						.exposuresAtEffects()
						.every(
							(entry) =>
								entry.reservedMicros === 1_500_000 && entry.unbounded === 0,
						),
				).toBe(true);
				const [tableName] = f.createdTables();
				if (!tableName || f.createdTables().length !== 1)
					throw Error("expected the admitted queue table");
				const limits = {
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
				const store = createAwsQueueAtomicStore({
					grant: {
						tableName,
						accountId: "000000000000",
						partition: "aws",
						region: "us-east-1",
						resourceEpoch: `sha256:${"a".repeat(64)}`,
						grantEpoch: `sha256:${"b".repeat(64)}`,
						allow: ["get", "set", "delete"],
					},
					verify: () => true,
					layer: f.awsLayers,
				});
				const now = () => 1000;
				const queue = createAtomicDurableQueue({ store, limits, now });
				const host = createDurableQueueWitHost(queue, {
					limits,
					now,
					authorize: () => true,
					maxInFlight: 2,
					timeoutMs: 5000,
				});
				expect(
					await host.enqueue({
						operation: { id: "v1.10000.abcdefghijklmn01", expiresAtMs: 10000n },
						message: {
							idempotencyKey: "job",
							body: new Uint8Array([1, 2]),
							attributes: [],
						},
					}),
				).toMatchObject({ tag: "committed", val: { messageId: "m1" } });
				expect(
					await host.dequeue({
						operation: { id: "v1.10000.abcdefghijklmn02", expiresAtMs: 10000n },
						maxMessages: 1,
						visibilityTimeoutMs: 10n,
					}),
				).toMatchObject({
					tag: "committed",
					val: [{ messageId: "m1", body: new Uint8Array([1, 2]) }],
				});
			} finally {
				f.authority.close();
				f.routeAuthority.close();
			}
		},
		30_000,
	);
	budgetCase(
		"blocks an unpriced mapped queue before any AWS Emulator mutation",
		() => fixture(false, false, true, "queue"),
		expectMissingPrice,
	);
	budgetCase(
		"reserves supplied pricing before creating the shared topic bus table",
		() => fixture(true, false, true, "topic-bus"),
		async (f) => {
			const assessment = await f.provider.assessPricing(program);
			expect(
				assessment.inventory.resources.map((entry) => entry.resourceId),
			).toEqual(["objects"]);
			expect(assessment).toMatchObject({
				admissionPath: {
					kind: "bounded-budget",
					budget: "evaluation-required",
				},
				budget: { evaluation: "not-evaluated", reservation: "not-created" },
			});
			const selected = await pricedSelection(f);
			expect(f.effects()).toBe(0);
			const result = await f.provider.applyWithAdmission(
				program,
				"request-1",
				selected,
			);
			expect(result.admission).toMatchObject({
				status: "admitted",
				budget: { evaluation: "allowed", reservation: "held" },
			});
			expect(f.createdTables()).toHaveLength(1);
			expect(f.mutationTargets()).toContain("DynamoDB_20120810.CreateTable");
			expect(f.exposuresAtEffects()).not.toHaveLength(0);
			expect(
				f
					.exposuresAtEffects()
					.every(
						(entry) =>
							entry.reservedMicros === 1_500_000 && entry.unbounded === 0,
					),
			).toBe(true);
		},
	);
	budgetCase(
		"blocks an unpriced shared topic bus before any AWS Emulator mutation",
		() => fixture(false, false, true, "topic-bus"),
		async (f) => {
			const assessment = await f.provider.assessPricing(program);
			expect(
				assessment.inventory.resources.map((entry) => entry.resourceId),
			).toEqual(["objects"]);
			expect(assessment).toMatchObject({
				pricing: { state: { case: "unavailable" } },
				budget: { evaluation: "not-evaluated", reservation: "not-created" },
			});
			await expect(f.provider.apply(program)).rejects.toMatchObject({
				code: "PRICING_MODEL_UNAVAILABLE",
			});
			expect(f.effects()).toBe(0);
			expect(f.authority.read(NOW).unboundedExposureCount).toBe(0);
		},
	);
	budgetCase(
		"rejects incomplete pricing for the shared topic bus even when unpriced use is authorized",
		() => fixture(true, true, true, "topic-bus", false),
		expectIncompleteTarget,
	);
	budgetCase(
		"records explicit unpriced exposure before creating the shared topic bus",
		() => fixture(false, true, true, "topic-bus"),
		async (f) => {
			const assessment = await f.provider.assessPricing(program);
			expect(assessment).toMatchObject({
				admissionPath: {
					kind: "unpriced-policy",
					budget: "bypassed-if-authorized",
				},
				budget: { evaluation: "not-evaluated", reservation: "not-created" },
			});
			const result = await f.provider.applyWithAdmission(program, "request-1");
			expect(result.admission).toMatchObject({
				status: "admitted",
				budget: { evaluation: "bypassed", reservation: "held" },
			});
			expect(f.createdTables()).toHaveLength(1);
			expect(f.exposuresAtEffects()).not.toHaveLength(0);
			expect(
				f
					.exposuresAtEffects()
					.every(
						(entry) => entry.reservedMicros === 0 && entry.unbounded === 1,
					),
			).toBe(true);
			expect(f.liabilityRequests()).toBe(0);
		},
	);
	budgetCase(
		"reserves supplied pricing before creating a mapped Cognito pool",
		() => fixture(true, false, true, "auth"),
		async (f) => {
			const selected = await pricedSelection(f);
			expect(f.effects()).toBe(0);
			const result = await f.provider.applyWithAdmission(
				program,
				"request-1",
				selected,
			);
			expect(result.admission).toMatchObject({
				status: "admitted",
				budget: { evaluation: "allowed", reservation: "held" },
			});
			expect(f.mutationTargets()).toContain(
				"AWSCognitoIdentityProviderService.CreateUserPool",
			);
			expect(
				f
					.exposuresAtEffects()
					.every(
						(entry) =>
							entry.reservedMicros === 1_500_000 && entry.unbounded === 0,
					),
			).toBe(true);
		},
	);
	budgetCase(
		"denies a mapped Cognito pool without pricing or explicit unpriced policy",
		() => fixture(false, false, true, "auth"),
		expectMissingPrice,
	);
	budgetCase(
		"records unbounded exposure before an authorized unpriced Cognito pool",
		() => fixture(false, true, true, "auth"),
		async (f) => {
			await f.provider.assessPricing(program);
			const result = await f.provider.applyWithAdmission(program, "request-1");
			expect(result.admission).toMatchObject({
				status: "admitted",
				budget: { evaluation: "bypassed", reservation: "held" },
			});
			expect(f.mutationTargets()).toContain(
				"AWSCognitoIdentityProviderService.CreateUserPool",
			);
			expect(
				f
					.exposuresAtEffects()
					.every(
						(entry) => entry.reservedMicros === 0 && entry.unbounded === 1,
					),
			).toBe(true);
			expect(f.liabilityRequests()).toBe(0);
		},
	);
	moto(
		"reserves supplied pricing before creating a mapped KMS key",
		async () => {
			const f = fixture(true, false, true, "crypto");
			try {
				const selected = await pricedSelection(f);
				expect(f.effects()).toBe(0);
				const result = await f.provider.applyWithAdmission(
					program,
					"request-1",
					selected,
				);
				expect(result.admission).toMatchObject({
					status: "admitted",
					budget: { evaluation: "allowed", reservation: "held" },
				});
				expect(f.mutationTargets()).toContain("TrentService.CreateKey");
				expect(
					f
						.exposuresAtEffects()
						.every(
							(entry) =>
								entry.reservedMicros === 1_500_000 && entry.unbounded === 0,
						),
				).toBe(true);
				const { keyId, keyArn } = result.outputs;
				if (!keyId || !keyArn) throw new Error("admitted KMS key missing");
				const arn =
					/^arn:(aws(?:-[a-z0-9]+)*):kms:([a-z0-9-]+):([0-9]{12}):key\/(.+)$/u.exec(
						keyArn,
					);
				if (!arn || arn[4] !== keyId || !arn[1] || !arn[2] || !arn[3])
					throw new Error("invalid admitted key ARN");
				const crypto = createAwsKmsCryptography({
					grant: {
						keyId,
						partition: arn[1],
						region: arn[2],
						accountId: arn[3],
						resourceEpoch: DIGEST,
						grantEpoch: DIGEST,
						allow: ["encrypt", "decrypt"],
					},
					verify: () => true,
					layer: f.awsLayers,
				});
				const appDefinition = bindle("shop", (b) => {
					const objects = b.crypto().allow("encrypt", "decrypt");
					return {
						objects,
						web: b
							.web((context) => async () => {
								const bound = awsHttpBindings(context).crypto("objects");
								const encrypted = await bound.encrypt({
									attemptId: "priced_encrypt_123",
									data: new Uint8Array([7, 8]),
								});
								if (encrypted.status !== "completed")
									return new Response(null, { status: 500 });
								const decrypted = await bound.decrypt({
									attemptId: "priced_decrypt_123",
									data: encrypted.data,
								});
								if (decrypted.status !== "completed")
									return new Response(null, { status: 500 });
								return Response.json({ data: Array.from(decrypted.data) });
							})
							.with(sessionReplay({ enabled: false }))
							.dependsOn(objects),
					};
				});
				const app = defineAwsHttpSource({
					bindle: withAwsKmsCryptography(appDefinition, { objects: true }),
					applicationName: "web",
					environment: { HOBO_RESOURCE_0: keyArn },
					resolveStores: () => ({ objects: crypto }),
					verifyBinding: (claim) =>
						claim.kind === "crypto" && claim.grant.keyId === keyId,
				});
				const response = await app.fetch(new Request("https://app.test"));
				expect(response.status).toBe(200);
				expect(await response.json()).toEqual({ data: [7, 8] });
				expect(f.mutationTargets()).toContain("TrentService.Encrypt");
				expect(f.mutationTargets()).toContain("TrentService.Decrypt");
				expect(f.authority.read(NOW).reservedMicros).toBe(1_500_000);
			} finally {
				f.authority.close();
				f.routeAuthority.close();
			}
		},
		30_000,
	);
	moto(
		"denies a mapped KMS key without pricing or explicit unpriced policy",
		async () => {
			const f = fixture(false, false, true, "crypto");
			try {
				const assessment = await f.provider.assessPricing(program);
				expect(assessment).toMatchObject({
					pricing: { state: { case: "unavailable" } },
					budget: { evaluation: "not-evaluated", reservation: "not-created" },
				});
				await expect(f.provider.apply(program)).rejects.toMatchObject({
					code: "PRICING_MODEL_UNAVAILABLE",
				});
				expect(f.effects()).toBe(0);
				expect(f.authority.read(NOW).unboundedExposureCount).toBe(0);
			} finally {
				f.authority.close();
				f.routeAuthority.close();
			}
		},
		30_000,
	);
	moto(
		"records unbounded exposure before an authorized unpriced KMS key",
		async () => {
			const f = fixture(false, true, true, "crypto");
			try {
				await f.provider.assessPricing(program);
				const result = await f.provider.applyWithAdmission(
					program,
					"request-1",
				);
				expect(result.admission).toMatchObject({
					status: "admitted",
					budget: { evaluation: "bypassed", reservation: "held" },
				});
				expect(f.mutationTargets()).toContain("TrentService.CreateKey");
				expect(
					f
						.exposuresAtEffects()
						.every(
							(entry) => entry.reservedMicros === 0 && entry.unbounded === 1,
						),
				).toBe(true);
				expect(f.liabilityRequests()).toBe(0);
			} finally {
				f.authority.close();
				f.routeAuthority.close();
			}
		},
		30_000,
	);
	official(
		"reserves pricing before creating a mapped SNS notification topic",
		async () => {
			const f = fixture(true, false, true, "notify");
			try {
				const selected = await pricedSelection(f);
				expect(f.effects()).toBe(0);
				const result = await f.provider.applyWithAdmission(
					program,
					"request-1",
					selected,
				);
				expect(result.admission).toMatchObject({
					status: "admitted",
					budget: { evaluation: "allowed", reservation: "held" },
				});
				expect(f.mutationTargets()).toContain("CreateTopic");
				expect(
					f
						.exposuresAtEffects()
						.every(
							(entry) =>
								entry.reservedMicros === 1_500_000 && entry.unbounded === 0,
						),
				).toBe(true);
				const [topicName] = f.createdTopics();
				if (!topicName || f.createdTopics().length !== 1)
					throw Error("admitted topic missing");
				const topicArn = result.outputs.topicArn;
				if (!topicArn) throw Error("admitted topic ARN missing");
				expect(topicArn).toBe(
					`arn:aws:sns:us-east-1:000000000000:${topicName}`,
				);
				const publisher = createAwsNotificationPublisher({
					grant: {
						topicName,
						accountId: "000000000000",
						partition: "aws",
						region: "us-east-1",
						resourceEpoch: DIGEST,
						grantEpoch: DIGEST,
					},
					verify: () => true,
					layer: f.awsLayers,
				});
				const appDefinition = bindle("shop", (b) => {
					const objects = b.notify().allow("send");
					return {
						objects,
						web: b
							.web(
								(context) => async () =>
									Response.json(
										await awsHttpBindings(context).notify("objects").send({
											attemptId: "abcdefghijklmnop",
											body: "priced notification",
										}),
									),
							)
							.with(sessionReplay({ enabled: false }))
							.dependsOn(objects),
					};
				});
				const app = defineAwsHttpSource({
					bindle: withAwsSnsNotification(appDefinition, { objects: true }),
					applicationName: "web",
					environment: { HOBO_RESOURCE_0: topicArn },
					resolveStores: () => ({ objects: publisher }),
					verifyBinding: (claim) =>
						claim.kind === "notify" && claim.grant.topicName === topicName,
				});
				expect(
					await (await app.fetch(new Request("https://app.test"))).json(),
				).toMatchObject({ status: "accepted" });
				expect(f.mutationTargets()).toContain("Publish");
				expect(f.authority.read(NOW).reservedMicros).toBe(1_500_000);
			} finally {
				f.authority.close();
				f.routeAuthority.close();
			}
		},
		30_000,
	);
	budgetCase(
		"blocks an unpriced notification topic without explicit authorization",
		() => fixture(false, false, true, "notify"),
		expectMissingPrice,
	);
	budgetCase(
		"records unbounded exposure before an authorized unpriced notification topic",
		() => fixture(false, true, true, "notify"),
		async (f) => {
			await f.provider.assessPricing(program);
			const result = await f.provider.applyWithAdmission(program, "request-1");
			expect(result.admission).toMatchObject({
				status: "admitted",
				budget: { evaluation: "bypassed", reservation: "held" },
			});
			expect(f.mutationTargets()).toContain("CreateTopic");
			expect(
				f
					.exposuresAtEffects()
					.every(
						(entry) => entry.reservedMicros === 0 && entry.unbounded === 1,
					),
			).toBe(true);
			expect(f.liabilityRequests()).toBe(0);
		},
	);
	budgetCase(
		"reserves the budget before creating a mapped rollout strategy",
		() => fixture(true, false, true, "rollout"),
		async (f) => {
			const selected = await pricedSelection(f);
			expect(f.effects()).toBe(0);
			const result = await f.provider.applyWithAdmission(
				program,
				"request-1",
				selected,
			);
			expect(result.admission).toMatchObject({
				status: "admitted",
				budget: { evaluation: "allowed", reservation: "held" },
			});
			expect(f.mutationRequests()).toContain("POST /deploymentstrategies");
			expect(
				f
					.exposuresAtEffects()
					.every(
						(entry) =>
							entry.reservedMicros === 1_500_000 && entry.unbounded === 0,
					),
			).toBe(true);
		},
	);
	budgetCase(
		"blocks a rollout strategy with unavailable pricing before provider effects",
		() => fixture(false, false, true, "rollout"),
		expectMissingPrice,
	);
	budgetCase(
		"blocks incomplete rollout pricing even when unpriced use is authorized",
		() => fixture(true, true, true, "rollout", false),
		async (f) => {
			const assessment = await f.provider.assessPricing(program);
			expect(assessment.admissionPath).toMatchObject({
				kind: "unavailable",
				code: "TARGET_PRICING_INCOMPLETE",
			});
			await expect(f.provider.apply(program)).rejects.toMatchObject({
				code: "TARGET_PRICING_INCOMPLETE",
			});
			expect(f.effects()).toBe(0);
			expect(f.authority.read(NOW).unboundedExposureCount).toBe(0);
		},
	);
	budgetCase(
		"holds unbounded exposure before an authorized unpriced rollout strategy",
		() => fixture(false, true, true, "rollout"),
		async (f) => {
			await f.provider.assessPricing(program);
			const result = await f.provider.applyWithAdmission(program, "request-1");
			expect(result.admission).toMatchObject({
				status: "admitted",
				budget: { evaluation: "bypassed", reservation: "held" },
			});
			expect(f.mutationRequests()).toContain("POST /deploymentstrategies");
			expect(
				f
					.exposuresAtEffects()
					.every(
						(entry) => entry.reservedMicros === 0 && entry.unbounded === 1,
					),
			).toBe(true);
			expect(f.liabilityRequests()).toBe(0);
		},
	);
	budgetCase(
		"reserves pricing before creating a mapped WebSocket API",
		() => fixture(true, false, true, "websocket"),
		async (f) => {
			const selected = await pricedSelection(f);
			expect(f.effects()).toBe(0);
			const result = await f.provider.applyWithAdmission(
				program,
				"request-1",
				selected,
			);
			expect(result.admission).toMatchObject({
				status: "admitted",
				budget: { evaluation: "allowed", reservation: "held" },
			});
			expect(f.mutationRequests()).toContain("POST /v2/apis");
			expect(
				f
					.exposuresAtEffects()
					.every(
						(entry) =>
							entry.reservedMicros === 1_500_000 && entry.unbounded === 0,
					),
			).toBe(true);
		},
	);
	budgetCase(
		"blocks an unpriced WebSocket API without explicit authorization",
		() => fixture(false, false, true, "websocket"),
		expectMissingPrice,
	);
	budgetCase(
		"records unbounded exposure before an authorized unpriced WebSocket API",
		() => fixture(false, true, true, "websocket"),
		async (f) => {
			await f.provider.assessPricing(program);
			const result = await f.provider.applyWithAdmission(program, "request-1");
			expect(result.admission).toMatchObject({
				status: "admitted",
				budget: { evaluation: "bypassed", reservation: "held" },
			});
			expect(f.mutationRequests()).toContain("POST /v2/apis");
			expect(
				f
					.exposuresAtEffects()
					.every(
						(entry) => entry.reservedMicros === 0 && entry.unbounded === 1,
					),
			).toBe(true);
			expect(f.liabilityRequests()).toBe(0);
		},
	);
	budgetCase(
		"records unbounded exposure before an explicitly authorized unpriced queue apply",
		() => fixture(false, true, true, "queue"),
		expectUnpricedAdmission,
	);
	it("retains the priced reservation when Vercel's emulator fails after creating the bucket", async () => {
		const f = fixture(true);
		try {
			const selected = await pricedSelection(f);
			await expect(
				f.provider.applyWithAdmission(program, "request-1", selected),
			).rejects.toMatchObject({ code: "APPLY_OUTCOME_UNKNOWN" });
			expect(f.exposuresAtEffects()).not.toHaveLength(0);
			expect(
				f
					.exposuresAtEffects()
					.every(
						(entry) =>
							entry.reservedMicros === 1_500_000 && entry.unbounded === 0,
					),
			).toBe(true);
			expect(f.authority.read(NOW).reservedMicros).toBe(1_500_000);
			expect(getAwsStore(f.server.store).s3Buckets.all()).toHaveLength(1);
		} finally {
			f.authority.close();
			f.routeAuthority.close();
		}
	}, 30_000);
	async function routePriced(f: ReturnType<typeof fixture>) {
		const assessment = await f.provider.assessPricing(program);
		if (
			assessment.pricing.state.case !== "model" ||
			!assessment.pricing.state.value.scenario
		)
			throw new Error("pricing missing");
		const { action, at, horizon } = assessment.pricing.state.value.scenario;
		const unknownInventory = createTargetPricingInventory({
			targetId: "yard-unknown",
			tenantId: "tenant-a",
			planDigest: assessment.inventory.planDigest,
			complete: true,
			evidenceRef: "inventory:unknown",
			resources: [
				{
					resourceId: "objects",
					providerId: "sandbox",
					providerAccountRef: "account-a",
					productId: "sandbox",
				},
			],
		});
		const ranking = rankIacTargets({
			tenantId: "tenant-a",
			workloadRef: "workload:1",
			action,
			at,
			horizon,
			candidates: [
				{
					workloadRef: "workload:1",
					inventory: unknownInventory,
					pricing: targetPricingUnavailable("no model supplied"),
				},
				{
					workloadRef: "workload:1",
					inventory: assessment.inventory,
					pricing: assessment.pricing,
				},
			],
		});
		expect(ranking).toMatchObject({
			coverage: "partial",
			ranking: [{ targetId: "yard-a" }],
			rejected: [
				{ targetId: "yard-unknown", code: "PRICING_MODEL_UNAVAILABLE" },
			],
			budget: { evaluation: "not-evaluated", reservation: "not-created" },
		});
		let failure: unknown;
		const result = await executeRankedIacTargets({
			authority: f.routeAuthority,
			tenantId: "tenant-a",
			requestId: "request-1",
			operation: {
				operationId: `sha256:${"f".repeat(64)}`,
				authorization: "host:proof",
			},
			ranking,
			candidates: [
				{
					targetId: "yard-a",
					run: async (requestId, expected, permit) => {
						try {
							const applied = await f.provider.applyWithAdmission(
								program,
								requestId,
								expected,
								permit,
							);
							return {
								outputs: applied.outputs ?? {},
								admission: applied.admission,
							};
						} catch (error) {
							failure = error;
							throw error;
						}
					},
				},
			],
		});
		expect(
			result,
			`provider failure: ${String(failure)}; route: ${JSON.stringify(result)}`,
		).toMatchObject({
			status: "selected",
			targetId: "yard-a",
			coverage: "partial",
			budget: { evaluation: "allowed", reservation: "held" },
		});
		expect(f.exposuresAtEffects()).not.toHaveLength(0);
		expect(
			f
				.exposuresAtEffects()
				.every(
					(entry) =>
						entry.reservedMicros === 1_500_000 && entry.unbounded === 0,
				),
		).toBe(true);
	}
	it("routes a priced external bucket around an unpriced target using the Vercel AWS emulator", async () => {
		const f = fixture(true, false, false, "external");
		try {
			expect(
				(
					await f.server.app.fetch(
						new Request("http://localhost:4566/existing-bucket", {
							method: "PUT",
						}),
					)
				).status,
			).toBe(200);
			await routePriced(f);
			expect(getAwsStore(f.server.store).s3Buckets.all()).toHaveLength(1);
		} finally {
			f.authority.close();
			f.routeAuthority.close();
		}
	}, 30_000);
	budgetCase(
		"routes a priced Alchemy bucket around an unpriced target using the official AWS Emulator",
		() => fixture(true, false, true),
		async (f) => {
			await routePriced(f);
			expect(
				f.mutationRequests().some((request) => request.startsWith("PUT /")),
			).toBe(true);
		},
	);
	it("rejects a priced selection without its mode before an emulator mutation", async () => {
		const f = fixture(true);
		try {
			const { targetId, inventoryHash, modelHash, quoteHash } =
				await pricedSelection(f);
			const malformed: Parameters<typeof f.provider.applyWithAdmission>[2] =
				JSON.parse(
					JSON.stringify({ targetId, inventoryHash, modelHash, quoteHash }),
				);
			await expect(
				f.provider.applyWithAdmission(program, "missing-mode", malformed),
			).rejects.toMatchObject({
				code: "EXPECTATION_INVALID",
				requiresReconciliation: false,
			});
			expect(f.effects()).toBe(0);
			expect(f.authority.read(NOW).reservedMicros).toBe(0);
			expect(getAwsStore(f.server.store).s3Buckets.all()).toHaveLength(0);
		} finally {
			f.authority.close();
			f.routeAuthority.close();
		}
	});
	it("denies missing pricing before an emulator mutation", async () => {
		const f = fixture(false);
		try {
			const assessment = await f.provider.assessPricing(program);
			expect(assessment).toMatchObject({
				pricing: { state: { case: "unavailable" } },
				budget: { evaluation: "not-evaluated", reservation: "not-created" },
			});
			const { action, at, horizon } = f.scenario;
			expect(
				rankIacTargets({
					tenantId: "tenant-a",
					workloadRef: "workload:1",
					action,
					at,
					horizon,
					candidates: [
						{
							workloadRef: "workload:1",
							inventory: assessment.inventory,
							pricing: assessment.pricing,
						},
					],
				}),
			).toMatchObject({
				ranking: [],
				rejected: [{ targetId: "yard-a", code: "PRICING_MODEL_UNAVAILABLE" }],
			});
			await expect(f.provider.apply(program)).rejects.toMatchObject({
				code: "PRICING_MODEL_UNAVAILABLE",
			});
			expect(f.effects()).toBe(0);
			expect(f.authority.read(NOW).reservedMicros).toBe(0);
			expect(getAwsStore(f.server.store).s3Buckets.all()).toHaveLength(0);
		} finally {
			f.authority.close();
			f.routeAuthority.close();
		}
	}, 30_000);
	it("retains unbounded exposure when explicitly admitted unpriced apply has an unknown outcome", async () => {
		const f = fixture(false, true);
		try {
			await f.provider.assessPricing(program);
			await expect(
				f.provider.applyWithAdmission(program, "request-1"),
			).rejects.toMatchObject({ code: "APPLY_OUTCOME_UNKNOWN" });
			expect(f.exposuresAtEffects()).not.toHaveLength(0);
			expect(
				f
					.exposuresAtEffects()
					.every(
						(entry) => entry.reservedMicros === 0 && entry.unbounded === 1,
					),
			).toBe(true);
			expect(f.authority.read(NOW).unboundedExposureCount).toBe(1);
			expect(f.liabilityRequests()).toBe(0);
			expect(getAwsStore(f.server.store).s3Buckets.all()).toHaveLength(1);
		} finally {
			f.authority.close();
			f.routeAuthority.close();
		}
	}, 30_000);
});
