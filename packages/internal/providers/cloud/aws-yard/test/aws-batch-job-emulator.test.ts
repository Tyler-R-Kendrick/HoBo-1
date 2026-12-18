/* oxlint-disable anti-slop/no-runtime-typeof */

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type {
	ComputeEnvironment,
	JobDefinition,
	JobQueue,
} from "@alchemy.run/aws/Batch";
import * as Credentials from "@alchemy.run/aws/Credentials";
import * as Endpoint from "@alchemy.run/aws/Endpoint";
import * as Batch from "@distilled.cloud/aws/batch";
import * as DynamoDB from "@distilled.cloud/aws/dynamodb";
import * as EC2 from "@distilled.cloud/aws/ec2";
import * as IAM from "@distilled.cloud/aws/iam";
import * as Retry from "@distilled.cloud/aws/Retry";
import { NodeHttpClient } from "@effect/platform-node";
import {
	type AlchemyBindleMapping,
	mapBindleToAlchemy,
} from "@hobo/iac-alchemy";
import * as Output from "alchemy/Output";
import { StackContext } from "alchemy/StackContext";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { expect, it } from "vitest";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import { sessionReplay } from "../../../../core/bindles/src/session-replay.js";
import type { BindleRuntimeContext } from "../../../../core/bindles/src/types.js";
import { testStack } from "../../../../testing/conformance/test/stack-fixture.js";
import { createAwsBatchJobSubmitter } from "../src/aws-batch-job.js";
import {
	awsBatchJobMappers,
	withAwsBatchJobs,
} from "../src/aws-batch-job-mapper.js";
import {
	awsJobBindings,
	defineAwsBatchJobSource,
} from "../src/aws-batch-job-source.js";
import { awsBoundBatchJobMappers } from "../src/aws-batch-job-source-mapper.js";
import {
	type AwsHttpEntrypoint,
	awsHttpBindings,
} from "../src/aws-http-runtime.js";
import { defineAwsHttpSource } from "../src/aws-http-source.js";
import { createAwsDynamoKvStore } from "../src/aws-kv.js";
import {
	awsDynamoKvBindleMappers,
	withAwsDynamoKv,
} from "../src/aws-kv-mapper.js";

const execute = promisify(execFile);

const runBatchSimulator = (simulator: "moto" | "official") => async () => {
	const endpoint =
		simulator === "moto"
			? process.env.HOBO_ALCHEMY_MOTO_ENDPOINT
			: process.env.HOBO_ALCHEMY_AWS_ENDPOINT;
	const url = new URL(endpoint ?? "");
	if (
		url.protocol !== (simulator === "moto" ? "http:" : "https:") ||
		!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
	)
		throw new Error("Batch simulator endpoint must be loopback");
	if (simulator === "moto") {
		const configured = await fetch(`${url.origin}/moto-api/config`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ batch: { use_docker: false } }),
		});
		if (!configured.ok) throw new Error("Batch simulator configuration failed");
	}
	const caPath = process.env.HOBO_ALCHEMY_AWS_CA;
	if (simulator === "official" && !caPath)
		throw new Error("AWS Emulator CA is required");
	const http =
		simulator === "official"
			? NodeHttpClient.layerUndiciOptions({
					connect: {
						ca: await readFile(caPath as string),
						servername: "localhost",
					},
				})
			: FetchHttpClient.layer;
	const accountId = simulator === "official" ? "000000000000" : "123456789012";
	const layer = Layer.mergeAll(
		Endpoint.of(url.origin),
		Credentials.fromCredentials(
			{
				accessKeyId: Redacted.make("local"),
				secretAccessKey: Redacted.make("local"),
			},
			"us-east-1",
		),
		http,
	);
	const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
	const roleName = `hobo-batch-${suffix}`;
	const tableName = `sessions-${suffix}`;
	const grant = {
		tableName,
		accountId,
		partition: "aws",
		region: "us-east-1",
		resourceEpoch: `sha256:${"a".repeat(64)}`,
		grantEpoch: `sha256:${"b".repeat(64)}`,
	};
	const store = createAwsDynamoKvStore({
		grant: { ...grant, allow: ["get"] },
		verify: () => true,
		layer,
	});
	let executedBytes: number[] = [];
	let executedAttempt = "";
	let observedSession: number[] = [];
	const entrypoint =
		(context: BindleRuntimeContext | undefined) => async (request: Request) => {
			if (!context) throw new Error("job context unavailable");
			executedBytes = [...new Uint8Array(await request.arrayBuffer())];
			executedAttempt = request.headers.get("hobo-job-attempt") ?? "";
			observedSession = [
				...((await awsJobBindings(context).kv("sessions").get("key")) ?? []),
			];
			return new Response(null, { status: 204 });
		};
	const definition = bindle("shop", (b) => {
		const sessions = b.kv().allow("get");
		return {
			sessions,
			worker: b
				.job(entrypoint)
				.with(sessionReplay({ enabled: false }))
				.allow("submit")
				.dependsOn(sessions),
		};
	});
	const selected = withAwsBatchJobs(
		withAwsDynamoKv(definition, { sessions: true }),
		{ worker: true },
	);
	const jobSource = defineAwsBatchJobSource({
		bindle: selected,
		jobName: "worker",
		resolveStores: () => ({ sessions: store }),
		verifyBinding: () => true,
	});

	const sourcePath = realpathSync(fileURLToPath(import.meta.url));
	const mapped = await Effect.runPromise(
		mapBindleToAlchemy(
			selected,
			{
				...awsDynamoKvBindleMappers<
					AwsHttpEntrypoint,
					typeof selected.requirements
				>(),
				job: awsBoundBatchJobMappers({
					image: `public.ecr.aws/example/worker@sha256:${"c".repeat(64)}`,
					executionRoleArn: `arn:aws:iam::${accountId}:role/${roleName}`,
					jobRoleArn: `arn:aws:iam::${accountId}:role/${roleName}`,
					maxvCpus: 4,
					source: jobSource,
					sourcePath,
					sourceFence: {
						sourceDigest: `sha256:${"a".repeat(64)}`,
						environmentDigest: `sha256:${"b".repeat(64)}`,
						proofRef: "host:test",
						verify: () => true,
					},
					verifyImage: () => true,
				}).job,
			},
			{ assessRequirements: () => ({ status: "supported" }) },
		).pipe(
			Effect.provideService(StackContext, testStack("shop")),
		) as Effect.Effect<AlchemyBindleMapping>,
	);
	const computeResource = mapped.resources.find(
		(resource) => resource.Type === "AWS.Batch.ComputeEnvironment",
	) as ComputeEnvironment | undefined;
	const queueResource = mapped.resources.find(
		(resource) => resource.Type === "AWS.Batch.JobQueue",
	) as JobQueue | undefined;
	const definitionResource = mapped.resources.find(
		(resource) => resource.Type === "AWS.Batch.JobDefinition",
	) as JobDefinition | undefined;
	if (!computeResource || !queueResource || !definitionResource)
		throw new Error("mapped Batch resources missing");
	const computeName = `${computeResource.LogicalId}-${suffix}`;
	const queueName = `${queueResource.LogicalId}-${suffix}`;
	const definitionName = `${definitionResource.LogicalId}-${suffix}`;
	const reports = bindle("reports", (b) => ({
		reports: b
			.job()
			.with(sessionReplay({ enabled: false }))
			.allow("submit"),
	}));
	const reportMapping = await Effect.runPromise(
		mapBindleToAlchemy(
			withAwsBatchJobs(reports, { reports: true }),
			awsBatchJobMappers({
				image: `public.ecr.aws/example/worker@sha256:${"c".repeat(64)}`,
				executionRoleArn: `arn:aws:iam::${accountId}:role/${roleName}`,
				maxvCpus: 4,
			}),
			{ assessRequirements: () => ({ status: "supported" }) },
		).pipe(
			Effect.provideService(StackContext, testStack("reports")),
		) as Effect.Effect<AlchemyBindleMapping>,
	);
	const reportCompute = reportMapping.resources.find(
		(resource) => resource.Type === "AWS.Batch.ComputeEnvironment",
	) as ComputeEnvironment | undefined;
	const reportQueue = reportMapping.resources.find(
		(resource) => resource.Type === "AWS.Batch.JobQueue",
	) as JobQueue | undefined;
	const reportDefinition = reportMapping.resources.find(
		(resource) => resource.Type === "AWS.Batch.JobDefinition",
	) as JobDefinition | undefined;
	if (!reportCompute || !reportQueue || !reportDefinition)
		throw new Error("mapped report Batch resources missing");
	const reportComputeName = `${reportCompute.LogicalId}-${suffix}`;
	const reportQueueName = `${reportQueue.LogicalId}-${suffix}`;
	const reportDefinitionName = `${reportDefinition.LogicalId}-${suffix}`;
	const reportComputeProperties = reportCompute.Props;
	const reportDefinitionProperties = reportDefinition.Props;
	const computeProperties = computeResource.Props;
	const definitionProperties = definitionResource.Props;
	if (
		computeProperties.managementType !== "MANAGED" ||
		computeProperties.type !== "FARGATE" ||
		typeof computeProperties.maxvCpus !== "number" ||
		typeof definitionProperties.image !== "string" ||
		typeof definitionProperties.executionRoleArn !== "string" ||
		definitionProperties.vcpus !== 0.25 ||
		definitionProperties.memory !== 512 ||
		definitionProperties.timeout !== "1 hour" ||
		definitionProperties.retryAttempts !== 1
	)
		throw new Error("mapped Batch properties are unresolved");
	if (
		reportComputeProperties.managementType !== "MANAGED" ||
		reportComputeProperties.type !== "FARGATE" ||
		typeof reportComputeProperties.maxvCpus !== "number" ||
		typeof reportDefinitionProperties.image !== "string" ||
		typeof reportDefinitionProperties.executionRoleArn !== "string" ||
		reportDefinitionProperties.vcpus !== 0.25 ||
		reportDefinitionProperties.memory !== 512 ||
		reportDefinitionProperties.timeout !== "1 hour" ||
		reportDefinitionProperties.retryAttempts !== 1
	)
		throw new Error("mapped report Batch properties are unresolved");

	if (!definitionProperties.environment)
		throw new Error("mapped job environment missing");
	const setup = Effect.gen(function* () {
		const table = yield* DynamoDB.createTable({
			TableName: tableName,
			AttributeDefinitions: [{ AttributeName: "pk", AttributeType: "S" }],
			KeySchema: [{ AttributeName: "pk", KeyType: "HASH" }],
			BillingMode: "PAY_PER_REQUEST",
		});
		const tableArn = table.TableDescription?.TableArn;
		if (
			!tableArn ||
			tableArn !== `arn:aws:dynamodb:us-east-1:${accountId}:table/${tableName}`
		)
			throw new Error("simulator table ARN mismatch");
		const jobEnvironment = yield* Output.evaluate(
			definitionProperties.environment,
			{ sessions: { tableArn } },
		) as Effect.Effect<Record<string, string>>;
		const vpcs = yield* EC2.describeVpcs({
			Filters: [{ Name: "is-default", Values: ["true"] }],
		});
		const vpc = vpcs.Vpcs?.[0]?.VpcId;
		if (!vpc) throw new Error("simulator has no default VPC");
		const groups = yield* EC2.describeSecurityGroups({
			Filters: [
				{ Name: "vpc-id", Values: [vpc] },
				{ Name: "group-name", Values: ["default"] },
			],
		});
		const subnets = yield* EC2.describeSubnets({
			Filters: [{ Name: "vpc-id", Values: [vpc] }],
		});
		const group = groups.SecurityGroups?.[0]?.GroupId;
		const subnet = subnets.Subnets?.[0]?.SubnetId;
		if (!group || !subnet)
			throw new Error("simulator default network is incomplete");
		const role = yield* IAM.createRole({
			RoleName: roleName,
			AssumeRolePolicyDocument: JSON.stringify({
				Version: "2012-10-17",
				Statement: [],
			}),
		});
		if (
			!role.Role.Arn ||
			role.Role.Arn !== definitionProperties.executionRoleArn
		)
			throw new Error("simulator role does not match the mapped definition");
		const compute = yield* Batch.createComputeEnvironment({
			computeEnvironmentName: computeName,
			type: "MANAGED",
			serviceRole: role.Role.Arn,
			computeResources: {
				type: "FARGATE",
				maxvCpus: computeProperties.maxvCpus,
				subnets: [subnet],
				securityGroupIds: [group],
			},
		});
		if (!compute.computeEnvironmentArn)
			throw new Error("simulator compute ARN missing");
		yield* Batch.createJobQueue({
			jobQueueName: queueName,
			state: "ENABLED",
			priority: 1,
			computeEnvironmentOrder: [
				{ order: 1, computeEnvironment: compute.computeEnvironmentArn },
			],
		});
		yield* Batch.registerJobDefinition({
			jobDefinitionName: definitionName,
			type: "container",
			platformCapabilities: ["FARGATE"],
			timeout: { attemptDurationSeconds: 3600 },
			retryStrategy: { attempts: 1 },
			containerProperties: {
				image: definitionProperties.image,
				executionRoleArn: definitionProperties.executionRoleArn,
				jobRoleArn: definitionProperties.jobRoleArn,
				environment: Object.entries(jobEnvironment).map(([name, value]) => ({
					name,
					value,
				})),
				resourceRequirements: [
					{ type: "VCPU", value: "0.25" },
					{ type: "MEMORY", value: "512" },
				],
			},
		});
		const reportEnvironment = yield* Batch.createComputeEnvironment({
			computeEnvironmentName: reportComputeName,
			type: "MANAGED",
			serviceRole: role.Role.Arn,
			computeResources: {
				type: "FARGATE",
				maxvCpus: reportComputeProperties.maxvCpus,
				subnets: [subnet],
				securityGroupIds: [group],
			},
		});
		if (!reportEnvironment.computeEnvironmentArn)
			throw new Error("simulator report compute ARN missing");
		yield* Batch.createJobQueue({
			jobQueueName: reportQueueName,
			state: "ENABLED",
			priority: 1,
			computeEnvironmentOrder: [
				{
					order: 1,
					computeEnvironment: reportEnvironment.computeEnvironmentArn,
				},
			],
		});
		yield* Batch.registerJobDefinition({
			jobDefinitionName: reportDefinitionName,
			type: "container",
			platformCapabilities: ["FARGATE"],
			timeout: { attemptDurationSeconds: 3600 },
			retryStrategy: { attempts: 1 },
			containerProperties: {
				image: reportDefinitionProperties.image,
				executionRoleArn: reportDefinitionProperties.executionRoleArn,
				jobRoleArn: reportDefinitionProperties.jobRoleArn,
				resourceRequirements: [
					{ type: "VCPU", value: "0.25" },
					{ type: "MEMORY", value: "512" },
				],
			},
		});
	}).pipe(Retry.none, Effect.provide(layer));
	await Effect.runPromise(setup);
	let ready = false;
	for (let attempt = 0; attempt < 40 && !ready; attempt++) {
		const table = await Effect.runPromise(
			DynamoDB.describeTable({ TableName: tableName }).pipe(
				Retry.none,
				Effect.provide(layer),
			),
		);
		ready = table.Table?.TableStatus === "ACTIVE";
		if (!ready) await new Promise((resolve) => setTimeout(resolve, 250));
	}
	if (!ready) throw new Error("simulator table did not become active");
	await Effect.runPromise(
		DynamoDB.putItem({
			TableName: tableName,
			Item: { pk: { S: "key" }, value: { B: new Uint8Array([1, 2]) } },
		}).pipe(Retry.none, Effect.provide(layer)),
	);
	const submitter = createAwsBatchJobSubmitter({
		grant: {
			queueName,
			definitionName,
			definitionRevision: "1",
			accountId,
			partition: "aws",
			region: "us-east-1",
			resourceEpoch: `sha256:${"a".repeat(64)}`,
			grantEpoch: `sha256:${"b".repeat(64)}`,
		},
		verify: () => true,
		layer,
	});
	const result = await submitter.submit({
		attemptId: "job_attempt_123456",
		payload: new Uint8Array([0, 127, 255]),
	});
	expect(result.status).toBe("accepted");
	if (result.status !== "accepted")
		throw new Error("simulator did not accept job");
	const described = await Effect.runPromise(
		Batch.describeJobs({ jobs: [result.receipt] }).pipe(
			Retry.none,
			Effect.provide(layer),
		),
	);
	expect(described.jobs?.[0]).toMatchObject({
		jobName: "hobo-job_attempt_123456",
		jobQueue: `arn:aws:batch:us-east-1:${accountId}:job-queue/${queueName}`,
	});
	expect(described.jobs?.[0]?.container?.environment).toContainEqual({
		name: "HOBO_JOB_PAYLOAD_BASE64",
		value: "AH//",
	});
	const app = bindle("shop", (b) => {
		const sessions = b.kv().allow("get");
		const worker = b
			.job(entrypoint)
			.with(sessionReplay({ enabled: false }))
			.allow("submit")
			.dependsOn(sessions);
		return {
			sessions,
			worker,
			web: b
				.web(
					(context) => async () =>
						Response.json(
							await awsHttpBindings(context)
								.job("worker")
								.submit({
									attemptId: "app_attempt_123456",
									payload: new Uint8Array([9, 8, 7]),
								}),
						),
				)
				.with(sessionReplay({ enabled: false }))
				.dependsOn(worker),
		};
	});
	const source = defineAwsHttpSource({
		bindle: withAwsBatchJobs(withAwsDynamoKv(app, { sessions: true }), {
			worker: true,
		}),
		applicationName: "web",
		environment: {
			HOBO_RESOURCE_0: `arn:aws:batch:us-east-1:${accountId}:job-queue/${queueName}`,
			HOBO_RESOURCE_0_DEFINITION: `arn:aws:batch:us-east-1:${accountId}:job-definition/${definitionName}:1`,
		},
		resolveStores: () => ({ worker: submitter }),
		verifyBinding: () => true,
	});
	const response = await source.fetch(new Request("https://app.test"));
	expect(response.status).toBe(200);
	const routed = (await response.json()) as {
		status: string;
		attemptId: string;
		receipt: string;
	};
	expect(routed).toMatchObject({
		status: "accepted",
		attemptId: "app_attempt_123456",
	});
	const routedJob = await Effect.runPromise(
		Batch.describeJobs({ jobs: [routed.receipt] }).pipe(
			Retry.none,
			Effect.provide(layer),
		),
	);
	expect(routedJob.jobs?.[0]?.jobQueue).toBe(
		`arn:aws:batch:us-east-1:${accountId}:job-queue/${queueName}`,
	);
	expect(routedJob.jobs?.[0]?.container?.environment).toContainEqual({
		name: "HOBO_JOB_PAYLOAD_BASE64",
		value: "CQgH",
	});
	if (simulator === "official") {
		const { stdout } = await execute(
			process.execPath,
			[
				"--experimental-wasm-stack-switching",
				"--import",
				fileURLToPath(
					new URL(
						"../../../../../../scripts/lib/ts-loader.mts",
						import.meta.url,
					),
				),
				fileURLToPath(new URL("./aws-job-component-live.mts", import.meta.url)),
				queueName,
				definitionName,
				reportQueueName,
				reportDefinitionName,
			],
			{ timeout: 120_000, maxBuffer: 2_000_000 },
		);
		const receipts = /aws-job-component:([A-Za-z0-9-]+):([A-Za-z0-9-]+)/u.exec(
			stdout,
		);
		const receipt = receipts?.[1];
		const reportReceipt = receipts?.[2];
		if (!receipt || !reportReceipt || receipt === reportReceipt)
			throw new Error(
				`job component did not return distinct receipts: ${stdout}`,
			);
		const componentJob = await Effect.runPromise(
			Batch.describeJobs({ jobs: [receipt] }).pipe(
				Retry.none,
				Effect.provide(layer),
			),
		);
		expect(componentJob.jobs?.[0]?.jobQueue).toBe(
			`arn:aws:batch:us-east-1:${accountId}:job-queue/${queueName}`,
		);
		expect(componentJob.jobs?.[0]?.container?.environment).toContainEqual({
			name: "HOBO_JOB_PAYLOAD_BASE64",
			value: "AwIB",
		});
		const reportJob = await Effect.runPromise(
			Batch.describeJobs({ jobs: [reportReceipt] }).pipe(
				Retry.none,
				Effect.provide(layer),
			),
		);
		expect(reportJob.jobs?.[0]?.jobQueue).toBe(
			`arn:aws:batch:us-east-1:${accountId}:job-queue/${reportQueueName}`,
		);
		expect(reportJob.jobs?.[0]?.container?.environment).toContainEqual({
			name: "HOBO_JOB_PAYLOAD_BASE64",
			value: "CAk=",
		});
	}
	const jobEnvironment = Object.fromEntries(
		(routedJob.jobs?.[0]?.container?.environment ?? []).flatMap((item) =>
			item.name === undefined || item.value === undefined
				? []
				: [[item.name, item.value]],
		),
	);
	await jobSource.run(jobEnvironment);
	expect(executedBytes).toEqual([9, 8, 7]);
	expect(executedAttempt).toBe("app_attempt_123456");
	expect(observedSession).toEqual([1, 2]);
};

(process.env.HOBO_ALCHEMY_MOTO_ENDPOINT ? it : it.skip)(
	"submits scoped job payloads through Moto",
	runBatchSimulator("moto"),
	30_000,
);
(process.env.HOBO_ALCHEMY_AWS_EMULATOR === "1" ? it : it.skip)(
	"submits scoped job payloads through the official AWS simulator",
	runBatchSimulator("official"),
	180_000,
);
