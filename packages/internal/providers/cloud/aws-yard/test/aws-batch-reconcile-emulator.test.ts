import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
	ComputeEnvironment,
	ComputeEnvironmentProvider,
	JobDefinition,
	JobDefinitionProvider,
	JobQueue,
	JobQueueProvider,
} from "@alchemy.run/aws/Batch";
import * as Credentials from "@alchemy.run/aws/Credentials";
import { Table, TableProvider } from "@alchemy.run/aws/DynamoDB";
import * as Endpoint from "@alchemy.run/aws/Endpoint";
import { AWSEnvironment } from "@alchemy.run/aws/Environment";
import { DockerLive } from "@alchemy.run/docker/Docker";
import * as Batch from "@distilled.cloud/aws/batch";
import { NodeHttpClient, NodeServices } from "@effect/platform-node";
import {
	type AlchemyBindleMapping,
	mapBindleToAlchemy,
} from "@hobo/iac-alchemy";
import { AlchemyContext } from "alchemy/AlchemyContext";
import { evaluate } from "alchemy/Output";
import * as Provider from "alchemy/Provider";
import { noopSession } from "alchemy/Report";
import { ResourceContext } from "alchemy/ResourceContext";
import { Stack } from "alchemy/Stack";
import { StackContext } from "alchemy/StackContext";
import { Stage } from "alchemy/Stage";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { expect, it } from "vitest";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import { sessionReplay } from "../../../../core/bindles/src/session-replay.js";
import { createAwsBatchJobSubmitter } from "../src/aws-batch-job.js";
import { withAwsBatchJobs } from "../src/aws-batch-job-mapper.js";
import { defineAwsBatchJobSource } from "../src/aws-batch-job-source.js";
import { awsBoundBatchJobMappers } from "../src/aws-batch-job-source-mapper.js";
import type { AwsHttpEntrypoint } from "../src/aws-http-runtime.js";
import {
	awsDynamoKvBindleMappers,
	withAwsDynamoKv,
} from "../src/aws-kv-mapper.js";
import { emulatorConnection } from "./local-fixture.js";

(process.env.HOBO_ALCHEMY_AWS_EMULATOR === "1" ? it : it.skip)(
	"reconciles all mapped Batch resources with Alchemy against the official simulator",
	async () => {
		const { endpoint, ca } = await emulatorConnection();
		const credentials = {
			accessKeyId: Redacted.make("local"),
			secretAccessKey: Redacted.make("local"),
		};
		const name = `hobo-batch-${randomUUID().slice(0, 8)}`;
		const stack = {
			name,
			stage: "test",
			resources: {},
			bindings: {},
			actions: {},
		};
		const definition = bindle(name, (b) => {
			const sessions = b.kv().allow("get");
			return {
				sessions,
				worker: b
					.job(() => async () => new Response(null, { status: 204 }))
					.with(sessionReplay({ enabled: false }))
					.allow("submit")
					.dependsOn(sessions),
			};
		});
		const selected = withAwsBatchJobs(
			withAwsDynamoKv(definition, { sessions: true }),
			{ worker: true },
		);
		const source = defineAwsBatchJobSource({
			bindle: selected,
			jobName: "worker",
			resolveStores: () => ({}),
			verifyBinding: () => true,
		});
		const jobs = awsBoundBatchJobMappers({
			image: `public.ecr.aws/example/worker@sha256:${"c".repeat(64)}`,
			executionRoleArn: "arn:aws:iam::000000000000:role/worker",
			jobRoleArn: "arn:aws:iam::000000000000:role/worker",
			maxvCpus: 4,
			source,
			sourcePath: realpathSync(fileURLToPath(import.meta.url)),
			sourceFence: {
				sourceDigest: `sha256:${"a".repeat(64)}`,
				environmentDigest: `sha256:${"b".repeat(64)}`,
				proofRef: "host:test",
				verify: () => true,
			},
			verifyImage: () => true,
		});
		const mapped = await Effect.runPromise(
			mapBindleToAlchemy(
				selected,
				{
					...awsDynamoKvBindleMappers<
						AwsHttpEntrypoint,
						typeof selected.requirements
					>(),
					job: jobs.job,
				},
				{ assessRequirements: () => ({ status: "supported" }) },
			).pipe(
				Effect.provideService(StackContext, stack),
			) as Effect.Effect<AlchemyBindleMapping>,
		);

		const compute = mapped.resources.find(
			(resource) => resource.Type === ComputeEnvironment.Type,
		) as ComputeEnvironment | undefined;
		const queue = mapped.resources.find(
			(resource) => resource.Type === JobQueue.Type,
		) as JobQueue | undefined;
		const jobDefinition = mapped.resources.find(
			(resource) => resource.Type === JobDefinition.Type,
		) as JobDefinition | undefined;
		const table = mapped.resources.find(
			(resource) => resource.Type === Table.Type,
		) as Table | undefined;
		if (!compute || !queue || !jobDefinition || !table)
			throw new Error("mapped resources are missing");
		const layer = Layer.mergeAll(
			Endpoint.of(endpoint.origin),
			Credentials.fromCredentials(credentials, "us-east-1"),
			NodeHttpClient.layerUndiciOptions({
				connect: { ca, servername: "localhost" },
			}),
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
			NodeServices.layer,
			DockerLive.pipe(Layer.provide(NodeServices.layer)),
			Layer.succeed(AlchemyContext, {
				dotAlchemy: "/tmp",
				dev: false,
				adopt: false,
			}),
			Layer.succeed(Stack, stack),
			Layer.succeed(Stage, "test"),
			Layer.succeed(ResourceContext, {
				logicalId: compute.LogicalId,
				fqn: compute.FQN,
				instanceId: "12345678901234567890123456789012",
				type: ComputeEnvironment.Type,
			}),
		);
		const run = <T>(effect: Effect.Effect<T, unknown, never>) =>
			Effect.runPromise(Effect.provide(effect, layer));
		const tableOutput = await run(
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
				Effect.provideService(ResourceContext, {
					logicalId: table.LogicalId,
					fqn: table.FQN,
					instanceId: "12345678901234567890123456789012",
					type: Table.Type,
				}),
			) as Effect.Effect<Table["Attributes"], unknown, never>,
		);
		const definitionProps = await run(
			evaluate(jobDefinition.Props, {
				[table.FQN]: tableOutput,
			}) as Effect.Effect<JobDefinition["Props"], unknown, never>,
		);
		expect(definitionProps.environment?.HOBO_RESOURCE_0).toBe(
			tableOutput.tableArn,
		);
		const computeOutput = await run(
			Effect.gen(function* () {
				const provider = yield* Provider.Provider<ComputeEnvironment>(
					ComputeEnvironment.Type,
				);
				return yield* provider.reconcile({
					id: compute.LogicalId,
					fqn: compute.FQN,
					instanceId: "12345678901234567890123456789012",
					session: noopSession,
					bindings: [],
					news: compute.Props,
					olds: undefined,
					output: undefined,
				});
			}).pipe(Effect.provide(ComputeEnvironmentProvider())) as Effect.Effect<
				ComputeEnvironment["Attributes"],
				unknown,
				never
			>,
		);
		const queueProps = await run(
			evaluate(queue.Props, { [compute.FQN]: computeOutput }) as Effect.Effect<
				JobQueue["Props"],
				unknown,
				never
			>,
		);
		expect(queueProps.computeEnvironments).toEqual([
			computeOutput.computeEnvironmentArn,
		]);
		const queueOutput = await run(
			Effect.gen(function* () {
				const provider = yield* Provider.Provider<JobQueue>(JobQueue.Type);
				return yield* provider.reconcile({
					id: queue.LogicalId,
					fqn: queue.FQN,
					instanceId: "12345678901234567890123456789012",
					session: noopSession,
					bindings: [],
					news: queueProps,
					olds: undefined,
					output: undefined,
				});
			}).pipe(
				Effect.provide(JobQueueProvider()),
				Effect.provideService(ResourceContext, {
					logicalId: queue.LogicalId,
					fqn: queue.FQN,
					instanceId: "12345678901234567890123456789012",
					type: JobQueue.Type,
				}),
			) as Effect.Effect<JobQueue["Attributes"], unknown, never>,
		);
		const definitionOutput = await run(
			Effect.gen(function* () {
				const provider = yield* Provider.Provider<JobDefinition>(
					JobDefinition.Type,
				);
				return yield* provider.reconcile({
					id: jobDefinition.LogicalId,
					fqn: jobDefinition.FQN,
					instanceId: "12345678901234567890123456789012",
					session: noopSession,
					bindings: [],
					news: definitionProps,
					olds: undefined,
					output: undefined,
				});
			}).pipe(
				Effect.provide(JobDefinitionProvider()),
				Effect.provideService(ResourceContext, {
					logicalId: jobDefinition.LogicalId,
					fqn: jobDefinition.FQN,
					instanceId: "12345678901234567890123456789012",
					type: JobDefinition.Type,
				}),
			) as Effect.Effect<JobDefinition["Attributes"], unknown, never>,
		);
		const observedDefinitions = await run(
			Batch.describeJobDefinitions({
				jobDefinitions: [definitionOutput.jobDefinitionArn],
			}) as Effect.Effect<Batch.DescribeJobDefinitionsResponse, unknown, never>,
		);
		expect(observedDefinitions.jobDefinitions?.[0]).toMatchObject({
			timeout: { attemptDurationSeconds: 3600 },
			retryStrategy: { attempts: 1 },
			containerProperties: {
				image: definitionProps.image,
				executionRoleArn: definitionProps.executionRoleArn,
				jobRoleArn: definitionProps.jobRoleArn,
				environment: expect.arrayContaining([
					{ name: "HOBO_RESOURCE_0", value: tableOutput.tableArn },
				]),
				resourceRequirements: expect.arrayContaining([
					{ type: "VCPU", value: "0.25" },
					{ type: "MEMORY", value: "512" },
				]),
			},
		});

		const submitter = createAwsBatchJobSubmitter({
			grant: {
				queueName: queueOutput.jobQueueName,
				definitionName: definitionOutput.jobDefinitionName,
				definitionRevision: String(definitionOutput.revision),
				accountId: "000000000000",
				partition: "aws",
				region: "us-east-1",
				resourceEpoch: `sha256:${"a".repeat(64)}`,
				grantEpoch: `sha256:${"b".repeat(64)}`,
			},
			verify: () => true,
			layer,
		});
		const submitted = await submitter.submit({
			attemptId: "reconcile_attempt_1",
			payload: new Uint8Array([4, 5, 6]),
		});
		expect(submitted.status).toBe("accepted");
		if (submitted.status !== "accepted")
			throw new Error("job was not accepted");
		const routed = await run(
			Batch.describeJobs({ jobs: [submitted.receipt] }) as Effect.Effect<
				Batch.DescribeJobsResponse,
				unknown,
				never
			>,
		);
		expect(routed.jobs?.[0]?.jobQueue).toBe(queueOutput.jobQueueArn);
		expect(routed.jobs?.[0]?.container?.environment).toContainEqual({
			name: "HOBO_RESOURCE_0",
			value: tableOutput.tableArn,
		});
		expect(routed.jobs?.[0]?.container?.environment).toContainEqual({
			name: "HOBO_JOB_PAYLOAD_BASE64",
			value: "BAUG",
		});

		const observed = await run(
			Batch.describeJobQueues({
				jobQueues: [queueOutput.jobQueueArn],
			}) as Effect.Effect<Batch.DescribeJobQueuesResponse, unknown, never>,
		);
		expect(
			observed.jobQueues?.[0]?.computeEnvironmentOrder?.[0]?.computeEnvironment,
		).toBe(computeOutput.computeEnvironmentArn);
	},
	60_000,
);
