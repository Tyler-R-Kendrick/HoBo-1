import { Cluster, Service, TaskDefinition } from "@alchemy.run/aws/ECS";
import { Providers } from "@alchemy.run/aws/Providers";
import { mapBindleToAlchemy } from "@hobo/iac-alchemy";
import { inMemoryState, Stack } from "alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { expect, it } from "vitest";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import {
	expectPricingCoverage,
	previewMappedResources,
	stub,
	withPlanDirectory,
} from "../../../iac/alchemy/test/yard-plan.js";
import { awsFargateContainerMappers } from "../src/aws-container-mapper.js";

it("requires pricing coverage for every mapped container resource", async () => {
	await withPlanDirectory("hobo-container-plan-", async (dir) => {
		const app = bindle("shop", (b) => ({
			worker: b.container({
				image: `public.ecr.aws/example/worker@sha256:${"a".repeat(64)}`,
				endpoints: { metrics: { port: 8080 } },
			}),
		}));
		const mappers = awsFargateContainerMappers({
			executionRoleArn: "arn:aws:iam::123456789012:role/container-execution",
			vpcId: "vpc-0123456789abcdef0",
			subnets: ["subnet-0123456789abcdef0"],
			securityGroups: ["sg-0123456789abcdef0"],
		});
		const program = mapBindleToAlchemy(app, mappers, {
			assessRequirements: () => ({ status: "supported" }),
		});
		const providers = Layer.effect(
			Providers,
			Provider.collection([Cluster, TaskDefinition, Service]),
		).pipe(
			Layer.provide(
				Layer.mergeAll(
					stub(Cluster),
					stub(TaskDefinition),
					Provider.succeed(Service, {
						precreate: () =>
							Effect.die(new Error("unexpected provider effect")),
						reconcile: () =>
							Effect.die(new Error("unexpected provider effect")),
						delete: () => Effect.void,
					}),
				),
			),
		);
		const stack = Stack(
			"Demo",
			{ providers, state: inMemoryState() },
			program.pipe(Effect.map(() => ({}))),
		);
		const plan = await previewMappedResources({
			stack,
			dir,
			vendor: "aws",
			productId: "sandbox",
			resources: [
				["worker-cluster", Cluster.Type],
				["worker-task", TaskDefinition.Type],
				["worker", Service.Type],
			],
			expectedChanges: 3,
		});
		expect(
			plan.resources.map((resource) => resource.resourceId).sort(),
		).toEqual(["worker", "worker-cluster", "worker-task"]);
		expectPricingCoverage(plan, [
			["worker", "4"],
			["worker-cluster", "4"],
			["worker-task", "4"],
		]);
	});
}, 30_000);
