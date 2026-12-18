import { Providers } from "@alchemy.run/aws/Providers";
import { Schedule } from "@alchemy.run/aws/Scheduler";
import { Queue } from "@alchemy.run/aws/SQS";
import { mapBindleToAlchemy } from "@hobo/iac-alchemy";
import { inMemoryState, Stack } from "alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { expect, it } from "vitest";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import { cadence } from "../../../../core/bindles/src/cadence.js";
import {
	expectPricingCoverage,
	previewMappedResources,
	stub,
	withPlanDirectory,
} from "../../../iac/alchemy/test/yard-plan.js";
import { awsBindleMappers } from "../src/aws.js";
import { awsStaticScheduleMappers } from "../src/aws-schedule.js";

it.each([
	"* * * * *",
	"0 3 */2 * *",
	"0 4 * * MON",
	"0 4 * * 1-5",
	"0 4 * * */2",
])(
	"requires pricing coverage for the mapped schedule and queue: %s",
	async (expression) => {
		await withPlanDirectory("hobo-schedule-plan-", async (dir) => {
			const app = bindle("shop", (b) => {
				const queue = b.queue();
				return {
					queue,
					tick: b.schedule().dependsOn(queue).with(cadence(expression)),
				};
			});
			const mappers = awsStaticScheduleMappers(awsBindleMappers(), {
				tick: {
					roleArn: "arn:aws:iam::123456789012:role/scheduler-send",
					input: "tick",
				},
			});
			const program = mapBindleToAlchemy(app, mappers, {
				assessRequirements: () => ({ status: "supported" }),
			});
			const providers = Layer.effect(
				Providers,
				Provider.collection([Queue, Schedule]),
			).pipe(Layer.provide(Layer.mergeAll(stub(Queue), stub(Schedule))));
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
					["queue", Queue.Type],
					["tick", Schedule.Type],
				],
				expectedChanges: 2,
			});
			expect(
				plan.resources.map((resource) => resource.resourceId).sort(),
			).toEqual(["queue", "tick"]);
			expectPricingCoverage(plan, [
				["queue", "4"],
				["tick", "4"],
			]);
		});
	},
	30_000,
);
