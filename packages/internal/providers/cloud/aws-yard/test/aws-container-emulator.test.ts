import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import * as Credentials from "@alchemy.run/aws/Credentials";
import {
	Cluster,
	ClusterProvider,
	Service,
	ServiceProvider,
	TaskDefinition,
	TaskDefinitionProvider,
} from "@alchemy.run/aws/ECS";
import * as Endpoint from "@alchemy.run/aws/Endpoint";
import { AWSEnvironment } from "@alchemy.run/aws/Environment";
import { DockerLive } from "@alchemy.run/docker/Docker";
import * as EC2 from "@distilled.cloud/aws/ec2";
import * as ECS from "@distilled.cloud/aws/ecs";
import * as IAM from "@distilled.cloud/aws/iam";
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
import { awsFargateContainerMappers } from "../src/aws-container-mapper.js";

(process.env.HOBO_ALCHEMY_AWS_EMULATOR === "1" ? it : it.skip)(
	"creates the mapped ECS configuration without reporting a non-converged service as ready",
	async () => {
		const endpoint = new URL(process.env.HOBO_ALCHEMY_AWS_ENDPOINT ?? "");
		if (
			endpoint.protocol !== "https:" ||
			!["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname)
		)
			throw new Error("AWS Emulator endpoint must be HTTPS loopback");
		const caPath = process.env.HOBO_ALCHEMY_AWS_CA;
		if (!caPath) throw new Error("AWS Emulator CA is required");
		const credentials = {
			accessKeyId: Redacted.make("local"),
			secretAccessKey: Redacted.make("local"),
		};
		const name = `hobo-ecs-${randomUUID().slice(0, 8)}`;
		const stack = {
			name,
			stage: "test",
			resources: {},
			bindings: {},
			actions: {},
		};
		const layer = Layer.mergeAll(
			Endpoint.of(endpoint.origin),
			Credentials.fromCredentials(credentials, "us-east-1"),
			NodeHttpClient.layerUndiciOptions({
				connect: { ca: await readFile(caPath), servername: "localhost" },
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
		);
		const run = <T>(
			effect: Effect.Effect<T, unknown, never>,
			label = "AWS request",
		) => {
			return Effect.runPromise(
				Effect.provide(effect.pipe(Effect.timeout("15 seconds")), layer),
			).catch((cause) => {
				throw new Error(`${label} failed`, { cause });
			});
		};
		const vpc = await run(
			EC2.createVpc({ CidrBlock: "10.42.0.0/16" }) as Effect.Effect<
				EC2.CreateVpcResult,
				unknown,
				never
			>,
		);
		if (!vpc.Vpc?.VpcId) throw new Error("emulator VPC missing");
		const subnet = await run(
			EC2.createSubnet({
				VpcId: vpc.Vpc.VpcId,
				CidrBlock: "10.42.1.0/24",
			}) as Effect.Effect<EC2.CreateSubnetResult, unknown, never>,
		);
		const group = await run(
			EC2.createSecurityGroup({
				GroupName: name,
				Description: name,
				VpcId: vpc.Vpc.VpcId,
			}) as Effect.Effect<EC2.CreateSecurityGroupResult, unknown, never>,
		);
		const role = await run(
			IAM.createRole({
				RoleName: name,
				AssumeRolePolicyDocument: JSON.stringify({
					Version: "2012-10-17",
					Statement: [
						{
							Effect: "Allow",
							Principal: { Service: "ecs-tasks.amazonaws.com" },
							Action: "sts:AssumeRole",
						},
					],
				}),
			}) as Effect.Effect<IAM.CreateRoleResponse, unknown, never>,
		);
		if (!subnet.Subnet?.SubnetId || !group.GroupId || !role.Role?.Arn)
			throw new Error("emulator network or role missing");
		const image = `public.ecr.aws/example/worker@sha256:${"a".repeat(64)}`;
		const app = bindle(name, (b) => ({
			worker: b.container({
				image,
				endpoints: { metrics: { port: 9090 }, http: { port: 8080 } },
				env: { MODE: "worker" },
			}),
		}));
		const mapped = await Effect.runPromise(
			mapBindleToAlchemy(
				app,
				awsFargateContainerMappers({
					vpcId: vpc.Vpc.VpcId,
					subnets: [subnet.Subnet.SubnetId],
					securityGroups: [group.GroupId],
					executionRoleArn: role.Role.Arn,
				}),
				{ assessRequirements: () => ({ status: "supported" }) },
			).pipe(
				Effect.provideService(StackContext, stack),
			) as Effect.Effect<AlchemyBindleMapping>,
		);
		const cluster = mapped.resources.find(
			(r) => r.Type === Cluster.Type,
		) as Cluster;
		const task = mapped.resources.find(
			(r) => r.Type === TaskDefinition.Type,
		) as TaskDefinition;
		const service = mapped.primary.worker as Service;
		if (!cluster || !task || !service || service.Type !== Service.Type)
			throw new Error("mapped ECS resources missing");
		const context = (resource: Cluster | TaskDefinition | Service) => ({
			logicalId: resource.LogicalId,
			fqn: resource.FQN,
			instanceId: "12345678901234567890123456789012",
			type: resource.Type,
		});
		const clusterOutput = await run(
			Effect.gen(function* () {
				const provider = yield* Provider.Provider<Cluster>(Cluster.Type);
				return yield* provider.reconcile({
					id: cluster.LogicalId,
					fqn: cluster.FQN,
					instanceId: "12345678901234567890123456789012",
					session: noopSession,
					bindings: [],
					news: cluster.Props,
					olds: undefined,
					output: undefined,
				});
			}).pipe(
				Effect.provide(ClusterProvider()),
				Effect.provideService(ResourceContext, context(cluster)),
			) as Effect.Effect<Cluster["Attributes"], unknown, never>,
		);
		const taskOutput = await run(
			Effect.gen(function* () {
				const provider = yield* Provider.Provider<TaskDefinition>(
					TaskDefinition.Type,
				);
				return yield* provider.reconcile({
					id: task.LogicalId,
					fqn: task.FQN,
					instanceId: "12345678901234567890123456789012",
					session: noopSession,
					bindings: [],
					news: task.Props,
					olds: undefined,
					output: undefined,
				});
			}).pipe(
				Effect.provide(TaskDefinitionProvider()),
				Effect.provideService(ResourceContext, context(task)),
			) as Effect.Effect<TaskDefinition["Attributes"], unknown, never>,
		);
		const registered = await run(
			ECS.describeTaskDefinition({
				taskDefinition: taskOutput.taskDefinitionArn,
			}) as Effect.Effect<ECS.DescribeTaskDefinitionResponse, unknown, never>,
		);
		expect(
			registered.taskDefinition?.containerDefinitions?.[0]?.portMappings,
		).toMatchObject([
			{ name: "http", containerPort: 8080, protocol: "tcp" },
			{ name: "metrics", containerPort: 9090, protocol: "tcp" },
		]);
		const props = await run(
			evaluate(service.Props, {
				[cluster.FQN]: clusterOutput,
				[task.FQN]: taskOutput,
			}) as Effect.Effect<Service["Props"], unknown, never>,
		);
		await expect(
			run(
				Effect.gen(function* () {
					const provider = yield* Provider.Provider<Service>(Service.Type);
					return yield* provider.reconcile({
						id: service.LogicalId,
						fqn: service.FQN,
						instanceId: "12345678901234567890123456789012",
						session: noopSession,
						bindings: [],
						news: props,
						olds: undefined,
						output: undefined,
					});
				}).pipe(
					Effect.provide(ServiceProvider()),
					Effect.provideService(ResourceContext, context(service)),
				) as Effect.Effect<Service["Attributes"], unknown, never>,
				"ECS service reconciliation",
			),
		).rejects.toMatchObject({
			message: "ECS service reconciliation failed",
			cause: { _tag: "TimeoutError" },
		});
		const listed = await run(
			ECS.listServices({ cluster: clusterOutput.clusterArn }) as Effect.Effect<
				ECS.ListServicesResponse,
				unknown,
				never
			>,
		);
		expect(listed.serviceArns).toHaveLength(1);
		const described = await run(
			ECS.describeServices({
				cluster: clusterOutput.clusterArn,
				services: listed.serviceArns ?? [],
			}) as Effect.Effect<ECS.DescribeServicesResponse, unknown, never>,
		);
		expect(described.services?.[0]).toMatchObject({
			taskDefinition: taskOutput.taskDefinitionArn,
			desiredCount: 1,
			runningCount: 0,
			networkConfiguration: {
				awsvpcConfiguration: {
					subnets: [subnet.Subnet.SubnetId],
					securityGroups: [group.GroupId],
					assignPublicIp: "DISABLED",
				},
			},
		});
	},
	120_000,
);
