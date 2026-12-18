import { Table } from "@alchemy.run/aws/DynamoDB";
import {
	type AlchemyBindleMapping,
	mapBindleToAlchemy,
} from "@hobo/iac-alchemy";
import * as Namespace from "alchemy/Namespace";
import { StackContext } from "alchemy/StackContext";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import {
	awsDynamoDurableTopicBusesMappers,
	awsDynamoDurableTopicBusMappers,
	withAwsDynamoDurableTopicBus,
	withAwsDynamoDurableTopicBuses,
} from "../src/aws-topic-bus-mapper.js";
import { awsDynamoDurableTopicMappers } from "../src/aws-topic-mapper.js";

const requirements = {
	assessRequirements: () => ({ status: "supported" as const }),
};
const stack = {
	name: "TopicBus",
	stage: "test",
	resources: {},
	bindings: {},
	actions: {},
};

describe("AWS shared topic bus mapping", () => {
	it("maps disjoint groups to separate shared tables regardless of group order", async () => {
		const app = bindle("shop", (b) => ({
			orders: b.topic(),
			dead: b.topic(),
			alerts: b.topic(),
			discard: b.topic(),
		}));
		const selected = withAwsDynamoDurableTopicBuses(app, [
			["orders", "dead"],
			["discard", "alerts"],
		]);
		const program = mapBindleToAlchemy(
			selected,
			awsDynamoDurableTopicBusesMappers([
				["alerts", "discard"],
				["dead", "orders"],
			]),
			requirements,
		);
		const mapped = await Effect.runPromise(
			Namespace.push("prod", program).pipe(
				Effect.provideService(StackContext, {
					...stack,
					resources: {},
					bindings: {},
					actions: {},
				}),
			) as Effect.Effect<AlchemyBindleMapping>,
		);
		expect(mapped.resources).toHaveLength(2);
		expect(mapped.primary.orders).toBe(mapped.primary.dead);
		expect(mapped.primary.alerts).toBe(mapped.primary.discard);
		expect(mapped.primary.orders).toMatchObject({
			Type: Table.Type,
			FQN: "prod/dead",
			Props: { partitionKey: "pk", billingMode: "PAY_PER_REQUEST" },
		});
		expect(mapped.primary.alerts).toMatchObject({
			Type: Table.Type,
			FQN: "prod/alerts",
			Props: { partitionKey: "pk", billingMode: "PAY_PER_REQUEST" },
		});
		expect(() =>
			awsDynamoDurableTopicBusesMappers([
				["orders", "dead"],
				["orders", "alerts"],
			]),
		).toThrow("must not overlap");
		expect(() =>
			mapBindleToAlchemy(
				selected,
				awsDynamoDurableTopicBusesMappers([
					["orders", "alerts"],
					["dead", "discard"],
				]),
				requirements,
			),
		).toThrow("exact explicit shared runtime choice");
	});
	it("shares the owner table within an Alchemy namespace", async () => {
		const app = bindle("shop", (b) => ({ orders: b.topic(), dead: b.topic() }));
		const selected = withAwsDynamoDurableTopicBus(app, ["orders", "dead"]);
		const program = mapBindleToAlchemy(
			selected,
			awsDynamoDurableTopicBusMappers(["orders", "dead"]),
			requirements,
		);
		const result = await Effect.runPromise(
			Namespace.push("prod", program).pipe(
				Effect.provideService(StackContext, stack),
			) as Effect.Effect<AlchemyBindleMapping>,
		);
		expect(result.primary.orders).toBe(result.primary.dead);
		expect(result.primary.dead?.FQN).toBe("prod/dead");
	});
	it("maps all declared topics to one Alchemy table and counts it once", async () => {
		const definition = bindle("shop", (b) => ({
			orders: b.topic().allow("publish"),
			dead: b.topic().allow("publish"),
		}));
		const selected = withAwsDynamoDurableTopicBus(definition, [
			"orders",
			"dead",
		]);
		const mappers = awsDynamoDurableTopicBusMappers(["orders", "dead"]);
		const mapping = await Effect.runPromise(
			mapBindleToAlchemy(selected, mappers, requirements).pipe(
				Effect.provideService(StackContext, stack),
			) as Effect.Effect<AlchemyBindleMapping>,
		);
		expect(mapping.resources).toHaveLength(1);
		expect(mapping.primary.orders).toBe(mapping.primary.dead);
		expect(mapping.primary.dead?.Type).toBe(Table.Type);
		expect(mapping.primary.dead?.FQN).toBe("dead");
		expect(mapping.primary.dead?.Props).toMatchObject({
			partitionKey: "pk",
			billingMode: "PAY_PER_REQUEST",
		});
	});
	it("rejects missing, duplicate and undeclared bus members", () => {
		expect(() => awsDynamoDurableTopicBusMappers(["orders"])).toThrow(
			"two or more",
		);
		expect(() => awsDynamoDurableTopicBusMappers(["orders", "orders"])).toThrow(
			"Duplicate",
		);
		const definition = bindle("shop", (b) => ({
			orders: b.topic(),
			dead: b.topic(),
			other: b.topic(),
		}));
		const selected = withAwsDynamoDurableTopicBus(definition, [
			"orders",
			"dead",
			"other",
		]);
		expect(() =>
			mapBindleToAlchemy(
				selected,
				awsDynamoDurableTopicBusMappers(["orders", "dead"]),
				requirements,
			),
		).toThrow("must match all declared topics");
	});
	it("preserves validation from a composed topic mapper", () => {
		const definition = bindle("shop", (b) => ({
			orders: b.topic(),
			dead: b.topic(),
		}));
		const selected = withAwsDynamoDurableTopicBus(definition, [
			"orders",
			"dead",
		]);
		const base = awsDynamoDurableTopicMappers();
		const guarded = {
			...base,
			topic: {
				...base.topic,
				validateGraph: () => {
					throw new Error("base validation");
				},
			},
		};
		expect(() =>
			mapBindleToAlchemy(
				selected,
				awsDynamoDurableTopicBusMappers(["orders", "dead"], guarded),
				requirements,
			),
		).toThrow("base validation");
	});
});
