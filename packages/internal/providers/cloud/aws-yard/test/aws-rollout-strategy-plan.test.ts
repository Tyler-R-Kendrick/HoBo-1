import { DeploymentStrategy } from "@alchemy.run/aws/AppConfig";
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
	withPlanDirectory,
} from "../../../iac/alchemy/test/yard-plan.js";
import {
	awsRolloutStrategyMappers,
	withAwsRolloutStrategies,
} from "../src/aws-rollout-strategy.js";

it("includes the mapped strategy in every pricing admission path", async () => {
	await withPlanDirectory("hobo-rollout-plan-", async (dir) => {
		const app = bindle("shop", (b) => ({ release: b.rollout() }));
		const program = mapBindleToAlchemy(
			withAwsRolloutStrategies(app, { release: true }),
			awsRolloutStrategyMappers({
				durationMinutes: 20,
				growthPercent: 25,
				bakeMinutes: 5,
			}),
			{ assessRequirements: () => ({ status: "supported" as const }) },
		);
		const stub = Provider.succeed(DeploymentStrategy, {
			precreate: () => Effect.die(new Error("unexpected provider effect")),
			reconcile: () => Effect.die(new Error("unexpected provider effect")),
			delete: () => Effect.void,
		});
		const providers = Layer.effect(
			Providers,
			Provider.collection([DeploymentStrategy]),
		).pipe(Layer.provide(stub));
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
			resources: [["release", DeploymentStrategy.Type]],
			expectedChanges: 1,
		});
		expect(plan.resources.map((resource) => resource.resourceId)).toEqual([
			"release",
		]);
		expectPricingCoverage(plan, [["release", "4"]]);
	});
}, 30_000);
