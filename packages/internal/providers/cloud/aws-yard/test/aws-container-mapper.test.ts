import {
	type AlchemyBindleMapping,
	mapBindleToAlchemy,
} from "@hobo/iac-alchemy";
import { StackContext } from "alchemy/StackContext";
import * as Effect from "effect/Effect";
import { describe, expect, it, vi } from "vitest";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import { awsBindleMappers, describeAwsPrimitiveSupport } from "../src/aws.js";
import { awsFargateContainerMappers } from "../src/aws-container-mapper.js";

const options = {
	executionRoleArn: "arn:aws:iam::000000000000:role/container-execution",
	vpcId: "vpc-0123456789abcdef0",
	subnets: ["subnet-0123456789abcdef0"],
	securityGroups: ["sg-0123456789abcdef0"],
} as const;
const stack = () => ({
	name: "shop",
	stage: "test",
	resources: {},
	bindings: {},
	actions: {},
});
const requirements = {
	assessRequirements: () => ({ status: "supported" as const }),
};
const image = `public.ecr.aws/example/worker@sha256:${"a".repeat(64)}`;
const run = (definition: ReturnType<typeof bindle>) =>
	Effect.runPromise(
		mapBindleToAlchemy(
			definition,
			awsFargateContainerMappers(options),
			requirements,
		).pipe(
			Effect.provideService(StackContext, stack()),
		) as Effect.Effect<AlchemyBindleMapping>,
	);

describe("AWS Fargate container mapping", () => {
	it("maps a pinned container and its environment to accounted Alchemy resources", async () => {
		const app = bindle("shop", (b) => ({
			worker: b.container({
				image,
				endpoints: { metrics: { port: 8080 } },
				env: { MODE: "worker" },
			}),
		}));
		const mapped = await run(app);
		expect(mapped.primary.worker?.Type).toBe("AWS.ECS.Service");
		expect(mapped.resources.map((resource) => resource.Type)).toEqual([
			"AWS.ECS.Cluster",
			"AWS.ECS.TaskDefinition",
			"AWS.ECS.Service",
		]);
		expect(mapped.resources[1]?.Props).toMatchObject({
			executionRoleArn: options.executionRoleArn,
			requiresCompatibilities: ["FARGATE"],
			containerDefinitions: [
				{
					image,
					portMappings: [{ containerPort: 8080, protocol: "tcp" }],
					environment: [{ name: "MODE", value: "worker" }],
				},
			],
		});
	});
	it("maps all named private endpoints to the ECS task definition", async () => {
		const app = bindle("shop", (b) => ({
			worker: b.container({
				image,
				endpoints: { metrics: { port: 9090 }, http: { port: 8080 } },
			}),
		}));
		const mapped = await run(app);
		expect(mapped.resources[1]?.Props).toMatchObject({
			containerDefinitions: [
				{
					portMappings: [
						{ name: "http", containerPort: 8080, protocol: "tcp" },
						{ name: "metrics", containerPort: 9090, protocol: "tcp" },
					],
				},
			],
		});
	});
	it("accepts the full sixteen-port bound", async () => {
		const endpoints = Object.fromEntries(
			Array.from({ length: 16 }, (_, i) => [
				`port-${String(i).padStart(2, "0")}`,
				{ port: 8000 + i },
			]),
		);
		const app = bindle("shop", (b) => ({
			worker: b.container({ image, endpoints }),
		}));
		const mapped = await run(app);
		expect(mapped.resources[1]?.Props).toMatchObject({
			containerDefinitions: [
				{
					portMappings: Array.from({ length: 16 }, (_, i) => ({
						name: `port-${String(i).padStart(2, "0")}`,
						containerPort: 8000 + i,
						protocol: "tcp",
					})),
				},
			],
		});
	});
	it("reports the lack of application and public ingress bindings", () => {
		const support = describeAwsPrimitiveSupport(
			[{ factory: "container", allowVerbs: [] }],
			awsFargateContainerMappers(options),
		)[0];
		expect(support).toMatchObject({
			status: "partial",
			bindsEntrypoint: false,
		});
		expect(support?.limitations.join(" ")).toContain("application bindings");
	});
	it.each([
		{ image: "example/worker:latest", endpoints: { metrics: { port: 8080 } } },
		{ image, endpoints: { metrics: { port: 8080, external: true } } },
		{ image, endpoints: { one: { port: 80 }, two: { port: 80 } } },
		{
			image,
			endpoints: { one: { port: 80 }, two: { port: 81, external: true } },
		},
		{ image, endpoints: {} },
		{
			image,
			endpoints: Object.fromEntries(
				Array.from({ length: 17 }, (_, i) => [`port-${i}`, { port: 8000 + i }]),
			),
		},
		{ image, endpoints: { BAD: { port: 80 } } },
		{
			image,
			endpoints: { metrics: { port: 8080 } },
			env: { INVALID: "\u0000" },
		},
		{
			image,
			endpoints: { metrics: { port: 8080 } },
			env: { INVALID: "\ud800" },
		},
		{
			image,
			endpoints: { metrics: { port: 8080 } },
			env: { INVALID: "🚀".repeat(1025) },
		},
		{ image },
	])(
		"rejects unsupported container shapes rather than losing semantics",
		(config) => {
			const app = bindle("shop", (b) => ({ worker: b.container(config) }));
			expect(() => run(app)).toThrow();
		},
	);
	it("rejects empty or malformed network authority", () => {
		expect(() =>
			awsFargateContainerMappers({ ...options, subnets: [] }),
		).toThrow();
		expect(() =>
			awsFargateContainerMappers({ ...options, vpcId: "default" }),
		).toThrow();
		expect(() =>
			awsFargateContainerMappers({
				...options,
				securityGroups: ["not-a-group"],
			}),
		).toThrow();
	});
	it("captures network options instead of observing later changes", async () => {
		const mutable = { ...options, subnets: [...options.subnets] as string[] };
		const mappers = awsFargateContainerMappers(mutable);
		mutable.subnets[0] = "subnet-00000000";
		const app = bindle("shop", (b) => ({
			worker: b.container({ image, endpoints: { metrics: { port: 8080 } } }),
		}));
		const mapped = await Effect.runPromise(
			mapBindleToAlchemy(app, mappers, requirements).pipe(
				Effect.provideService(StackContext, stack()),
			) as Effect.Effect<AlchemyBindleMapping>,
		);
		expect(mapped.primary.worker?.Props).toMatchObject({
			subnets: options.subnets,
		});
	});
	it("composes with a mapper set without invoking accessors or replacing a container mapper", () => {
		const base = awsBindleMappers();
		expect(awsFargateContainerMappers(options, base).queue).toBe(base.queue);
		const getter = vi.fn(() => base.queue);
		const forged = Object.defineProperty({}, "queue", {
			enumerable: true,
			get: getter,
		});
		expect(() => awsFargateContainerMappers(options, forged)).toThrow();
		expect(getter).not.toHaveBeenCalled();
		expect(() =>
			awsFargateContainerMappers(options, awsFargateContainerMappers(options)),
		).toThrow();
	});
});
