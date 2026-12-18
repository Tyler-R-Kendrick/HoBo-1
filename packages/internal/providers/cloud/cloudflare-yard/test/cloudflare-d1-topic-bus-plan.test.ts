import { Database } from "@alchemy.run/cloudflare/D1/Database";
import { Providers } from "@alchemy.run/cloudflare/Providers";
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
	cloudflareD1TopicBusesMapper,
	cloudflareD1TopicBusMapper,
	withCloudflareD1TopicBus,
	withCloudflareD1TopicBuses,
} from "../src/cloudflare-d1-topic-bus.js";

it("requires explicit pricing coverage for the mapped D1 durable topic bus", async () => {
	await withPlanDirectory("hobo-queue-plan-", async (dir) => {
		const app = bindle("jobs-app", (b) => ({
			orders: b.topic().allow("publish", "subscribe"),
			dead: b.topic().allow("publish", "subscribe"),
		}));
		const program = mapBindleToAlchemy(
			withCloudflareD1TopicBus(app, ["orders", "dead"]),
			{ topic: cloudflareD1TopicBusMapper(["orders", "dead"]) },
			{ assessRequirements: () => ({ status: "supported" }) },
		);
		const providers = Layer.effect(
			Providers,
			Provider.collection([Database]),
		).pipe(Layer.provide(stub(Database)));
		const stack = Stack(
			"Demo",
			{ providers, state: inMemoryState() },
			program.pipe(Effect.map(() => ({}))),
		);
		const plan = await previewMappedResources({
			stack,
			dir,
			vendor: "cloudflare",
			productId: "d1",
			resources: [["dead", Database.Type]],
			expectedChanges: 1,
		});
		expect(plan.resources.map((resource) => resource.resourceId)).toEqual([
			"dead",
		]);
		expectPricingCoverage(plan, [["dead", "4"]], "d1");
	});
}, 30000);

it("requires pricing for each independently mapped D1 topic bus", async () => {
	await withPlanDirectory("hobo-topic-buses-plan-", async (dir) => {
		const app = bindle("shop", (b) => ({
			orders: b.topic(),
			dead: b.topic(),
			alerts: b.topic(),
			discard: b.topic(),
		}));
		const groups = [
			["orders", "dead"],
			["alerts", "discard"],
		] as const;
		const program = mapBindleToAlchemy(
			withCloudflareD1TopicBuses(app, groups),
			{ topic: cloudflareD1TopicBusesMapper(groups) },
			{ assessRequirements: () => ({ status: "supported" }) },
		);
		const providers = Layer.effect(
			Providers,
			Provider.collection([Database]),
		).pipe(Layer.provide(stub(Database)));
		const stack = Stack(
			"Demo",
			{ providers, state: inMemoryState() },
			program.pipe(Effect.map(() => ({}))),
		);
		const plan = await previewMappedResources({
			stack,
			dir,
			vendor: "cloudflare",
			productId: "d1",
			resources: [
				["alerts", Database.Type],
				["dead", Database.Type],
			],
			expectedChanges: 2,
		});
		expect(
			plan.resources.map((resource) => resource.resourceId).sort(),
		).toEqual(["alerts", "dead"]);
		expectPricingCoverage(
			plan,
			[
				["dead", "4"],
				["alerts", "3"],
			],
			"d1",
		);
	});
}, 30000);
