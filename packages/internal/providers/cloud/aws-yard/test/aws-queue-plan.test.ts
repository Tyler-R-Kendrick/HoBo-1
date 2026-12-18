import { Table } from "@alchemy.run/aws/DynamoDB";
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
import {
	awsDynamoDurableQueueMappers,
	withAwsDynamoDurableQueue,
} from "../src/aws-queue-mapper.js";

it("requires explicit pricing coverage for the mapped durable queue table", async () => {
	await withPlanDirectory("hobo-queue-plan-", async (dir) => {
		const app = bindle("jobs-app", (b) => ({
			jobs: b.queue().allow("enqueue", "dequeue"),
		}));
		const program = mapBindleToAlchemy(
			withAwsDynamoDurableQueue(app, { jobs: true }),
			awsDynamoDurableQueueMappers(),
			{ assessRequirements: () => ({ status: "supported" }) },
		);
		const providers = Layer.effect(
			Providers,
			Provider.collection([Table]),
		).pipe(Layer.provide(stub(Table)));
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
			resources: [["jobs", Table.Type]],
			expectedChanges: 1,
		});
		expect(plan.resources.map((resource) => resource.resourceId)).toEqual([
			"jobs",
		]);
		expectPricingCoverage(plan, [["jobs", "4"]]);
	});
}, 30000);
