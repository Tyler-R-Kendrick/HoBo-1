import { Resource } from "alchemy";
import * as Provider from "alchemy/Provider";
import type { Stack } from "alchemy/Stack";
import { StackContext } from "alchemy/StackContext";
import * as Effect from "effect/Effect";
import { describe, expect, it, vi } from "vitest";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import { sessionReplay } from "../../../../core/bindles/src/session-replay.js";
import type { BindleEntrypoint } from "../../../../core/bindles/src/types.js";
import {
	DURABLE_MESSAGING_LIMITS,
	type DurableMessaging,
} from "../../../../core/kernel/src/index.js";
import {
	createBindleTopicWitHost,
	createDurableMessagingLifecycle,
	createDurableMessagingLimitsGrant,
} from "../../../../runtime/core/src/durable-messaging-host.js";
import { mapBindleToAlchemy } from "../src/bindle.js";
import type { AlchemyPrimitiveMapper } from "../src/bindle-contract.js";

function portFixture(): DurableMessaging {
	const unused = async () => {
		throw new Error("unexpected operation");
	};
	return {
		limits: DURABLE_MESSAGING_LIMITS,
		ensureTopic: unused,
		ensureSubscription: unused,
		publish: vi.fn<DurableMessaging["publish"]>(async ({ message }) => ({
			status: "committed",
			value: { messageId: message.id, sequence: 1 },
		})),
		consume: unused,
		ack: unused,
		nack: unused,
		compact: unused,
		events: unused,
	};
}

async function verifyProvider<Type extends string>(type: Type) {
	type Physical = Resource<Type, object, { id: string }>;
	const Physical = Resource<Physical>(type);
	const entrypoint = () => "web";
	const definition = bindle("shop", (b) => {
		const orders = b.topic().allow("publish");
		const audit = b.topic().allow("publish");
		return {
			orders,
			audit,
			web: b
				.web(entrypoint)
				.with(sessionReplay({ enabled: false }))
				.dependsOn(orders, audit),
		};
	});
	type Mapper = AlchemyPrimitiveMapper<
		BindleEntrypoint,
		typeof definition.requirements,
		Stack | Provider.Provider<Physical>
	>;
	const shared = (input: Parameters<Mapper["build"]>[0], owner: string) => {
		const primary = input.dependencies[owner];
		if (primary === undefined) throw new Error("missing shared resource");
		return primary;
	};
	const prior = (input: Parameters<Mapper["build"]>[0], owner: string) => {
		const primary = input.priorPrimitives?.[owner];
		if (primary === undefined) throw new Error("missing prior resource");
		return primary;
	};
	const topic: Mapper = {
		resourceTypes: [type],
		operations: ["publish"],
		annotations: [],
		bindsEntrypoint: false,
		validateGraph: ({ nodes }) => {
			if (
				nodes.web?.dependencies.length !== 2 ||
				!nodes.web.dependencies.includes("orders") ||
				!nodes.web.dependencies.includes("audit")
			)
				throw new Error("invalid topic graph");
		},
		build: (input) =>
			input.declaration.name === "audit"
				? Effect.gen(function* () {
						const primary = yield* Physical("bus", {});
						return { primary, resources: [primary], boundDependencies: [] };
					})
				: Effect.succeed({
						primary: prior(input, "audit"),
						resources: [],
						sharedPrimitive: "audit",
						boundDependencies: [],
					}),
	};
	const web: Mapper = {
		resourceTypes: [type],
		operations: [],
		annotations: ["hobo:session-replay"],
		bindsEntrypoint: true,
		build: (input) =>
			Effect.succeed({
				primary: shared(input, "orders"),
				resources: [],
				sharedDependency: "orders",
				boundDependencies: ["orders", "audit"],
				boundEntrypoint: entrypoint,
			}),
	};
	const mapping = await Effect.runPromise(
		mapBindleToAlchemy(
			definition,
			{ topic, web },
			{
				assessRequirements: () => ({ status: "supported" }),
			},
		).pipe(
			Effect.provideService(StackContext, {
				name: "Shop",
				stage: "test",
				resources: {},
				bindings: {},
				actions: {},
			}),
			Effect.provide(
				Provider.succeed(Physical, {
					reconcile: () => Effect.succeed({ id: "bus" }),
					delete: () => Effect.void,
				}),
			),
		),
	);
	expect(mapping.resources).toHaveLength(1);
	expect(mapping.primary.orders).toBe(mapping.primary.audit);
	expect(mapping.primary.orders).toBe(mapping.primary.web);
	const port = portFixture();
	const bound = createBindleTopicWitHost(
		port,
		{
			bindleName: definition.name,
			applicationName: "web",
			resources: definition.resources,
			edges: definition.edges,
			bindings: [
				{ resourceName: "orders", topic: "tenant.orders", subscriptions: [] },
				{ resourceName: "audit", topic: "tenant.audit", subscriptions: [] },
			],
		},
		{
			lifecycle: createDurableMessagingLifecycle(),
			limitsGrant: createDurableMessagingLimitsGrant(),
			verify: (claim) =>
				claim.port === port &&
				claim.bindleName === definition.name &&
				claim.applicationName === "web" &&
				mapping.primary[claim.binding.resourceName] === mapping.primary.web,
		},
	);
	const operation = (nonce: string) => ({
		id: `v1.2000000000000.${nonce}`,
		expiresAtMs: 2000000000000n,
	});
	const message = {
		id: "msg",
		subject: "created",
		payload: new Uint8Array([1]),
		attributes: [],
	};
	for (const [topicName, nonce] of [
		["orders", "ordersnonce12345"],
		["audit", "auditnonce123456"],
	] as const)
		expect(
			(
				await bound.topic(topicName).publish({
					operation: operation(nonce),
					message,
				})
			).tag,
		).toBe("committed");
	expect(() => bound.topic("other")).toThrow();
	expect(
		(
			await bound.host.publish({
				operation: operation("othernonce123456"),
				topic: "other",
				message,
			})
		).tag,
	).toBe("unknown");
	expect(port.publish).toHaveBeenCalledTimes(2);
	expect(port.publish).toHaveBeenNthCalledWith(
		1,
		expect.objectContaining({ topic: "tenant.orders" }),
	);
	expect(port.publish).toHaveBeenNthCalledWith(
		2,
		expect.objectContaining({ topic: "tenant.audit" }),
	);
}

describe("provider-neutral Alchemy topic mapping with test providers", () => {
	for (const type of ["Spec.First", "Spec.Second"] as const)
		it(`maps declared topics and counts ${type} once`, async () =>
			verifyProvider(type));
	it.each([
		"missing-validator",
		"wrong-owner",
		"both-sharing-modes",
		"extra-resource",
	] as const)("rejects unsafe shared mapping: %s", async (mode) => {
		type Physical = Resource<"Spec.Shared", object, { id: string }>;
		const Physical = Resource<Physical>("Spec.Shared");
		const definition = bindle("shared", (b) => ({
			a: b.topic(),
			z: b.topic(),
		}));
		type Mapper = AlchemyPrimitiveMapper<
			BindleEntrypoint,
			typeof definition.requirements,
			Stack | Provider.Provider<Physical>
		>;
		const mapper: Mapper = {
			resourceTypes: ["Spec.Shared"],
			operations: [],
			annotations: [],
			bindsEntrypoint: false,
			build: (input) =>
				Effect.gen(function* () {
					if (input.declaration.name === "a") {
						const primary = yield* Physical("shared", {});
						return { primary, resources: [primary], boundDependencies: [] };
					}
					const primary = input.priorPrimitives?.a;
					if (!primary) throw new Error("missing fixture");
					if (mode === "extra-resource") yield* Physical("unreported", {});
					const shared = {
						primary,
						resources: [],
						sharedPrimitive: mode === "wrong-owner" ? "missing" : "a",
						boundDependencies: [],
					};
					if (mode === "both-sharing-modes")
						Object.assign(shared, { sharedDependency: "a" });
					return shared;
				}),
		};
		if (mode !== "missing-validator")
			Object.defineProperty(mapper, "validateGraph", {
				value: () => {},
				enumerable: true,
			});
		await expect(
			Effect.runPromise(
				mapBindleToAlchemy(
					definition,
					{ topic: mapper },
					{ assessRequirements: () => ({ status: "supported" }) },
				).pipe(
					Effect.provideService(StackContext, {
						name: "Shared",
						stage: "test",
						resources: {},
						bindings: {},
						actions: {},
					}),
					Effect.provide(
						Provider.succeed(Physical, {
							reconcile: () => Effect.succeed({ id: "bus" }),
							delete: () => Effect.void,
						}),
					),
				),
			),
		).rejects.toThrow("MAPPING_INCOMPLETE");
	});
});
