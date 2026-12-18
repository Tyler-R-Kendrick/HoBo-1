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
	awsDynamoDurableTopicBusesMappers,
	withAwsDynamoDurableTopicBuses,
} from "../src/aws-topic-bus-mapper.js";
import {
	awsDynamoDurableTopicMappers,
	withAwsDynamoDurableTopic,
} from "../src/aws-topic-mapper.js";

it.each([false, true])(
	"requires pricing coverage for both mapped topic journals (shared buses: %s)",
	async (sharedBuses) => {
		await withPlanDirectory("hobo-topic-plan-", async (dir) => {
			const groups = [
				["events", "events-dead"],
				["audit", "audit-dead"],
			] as const;
			const app = sharedBuses
				? withAwsDynamoDurableTopicBuses(
						bindle("shop", (b) => ({
							events: b.topic(),
							"events-dead": b.topic(),
							audit: b.topic(),
							"audit-dead": b.topic(),
						})),
						groups,
					)
				: withAwsDynamoDurableTopic(
						bindle("shop", (b) => ({ events: b.topic(), audit: b.topic() })),
						{ events: true, audit: true },
					);
			const mappers = sharedBuses
				? awsDynamoDurableTopicBusesMappers(groups)
				: awsDynamoDurableTopicMappers();
			const program = mapBindleToAlchemy(app, mappers, {
				assessRequirements: () => ({ status: "supported" }),
			});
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
				resources: [
					["events", Table.Type],
					["audit", Table.Type],
				],
				expectedChanges: 2,
			});
			expect(
				plan.resources.map((resource) => resource.resourceId).sort(),
			).toEqual(["audit", "events"]);
			expectPricingCoverage(plan, [
				["events", "4"],
				["audit", "4"],
			]);
		});
	},
	30_000,
);
