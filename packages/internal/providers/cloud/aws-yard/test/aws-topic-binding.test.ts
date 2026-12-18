import { createAtomicTopicPort } from "@hobo/runtime-core/atomic-topic-port";
import { expect, it } from "vitest";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import { sessionReplay } from "../../../../core/bindles/src/session-replay.js";
import { createAwsBindleApplication } from "../src/aws-http-runtime.js";
import { defineAwsHttpSource } from "../src/aws-http-source.js";
import {
	createAwsQueueAtomicStore,
	createAwsTopicAtomicStore,
} from "../src/aws-queue-atomic-store.js";
import { withAwsDynamoDurableTopicBus } from "../src/aws-topic-bus-mapper.js";
import { withAwsDynamoDurableTopic } from "../src/aws-topic-mapper.js";
import { localAwsLayer } from "./local-fixture.js";

it("rejects subscription grants on a dedicated single-topic mapping", () => {
	const definition = bindle("topic-app", (b) => {
		const events = b.topic().allow("subscribe");
		return {
			events,
			web: b
				.web(() => () => new Response("ok"))
				.with(sessionReplay({ enabled: false }))
				.dependsOn(events),
		};
	});
	const selected = withAwsDynamoDurableTopic(definition, { events: true });
	expect(() =>
		defineAwsHttpSource({
			bindle: selected,
			applicationName: "web",
			environment: {},
			resolveStores: () => ({}),
			verifyBinding: () => true,
		}),
	).toThrow("AWS application operation is unsupported");
});

it("accepts only the attested topic publisher for the exact mapped table", async () => {
	const definition = bindle("topic-app", (b) => {
		const events = b.topic().allow("publish");
		return {
			events,
			web: b
				.web(() => () => new Response("ok"))
				.with(sessionReplay({ enabled: false }))
				.dependsOn(events),
		};
	});
	const selected = withAwsDynamoDurableTopic(definition, { events: true });
	const layer = localAwsLayer();
	const options = {
		grant: {
			tableName: "events",
			accountId: "000000000000",
			partition: "aws",
			region: "us-east-1",
			resourceEpoch: `sha256:${"a".repeat(64)}`,
			grantEpoch: `sha256:${"b".repeat(64)}`,
			allow: ["get", "set"] as const,
		},
		verify: () => true,
		layer,
	};
	const makePort = (store = createAwsTopicAtomicStore(options)) =>
		createAtomicTopicPort({
			store,
			scope: { tenant: "tenant", instance: "app" },
			topic: "orders",
			semanticDigest: `sha256:${"c".repeat(64)}`,
			now: () => 1_000,
			authorize: () => true,
		});
	const port = makePort();
	const arn = "arn:aws:dynamodb:us-east-1:000000000000:table/events";
	const source = (
		physicalName: string,
		value: typeof port,
		verifyBinding = () => true,
	) =>
		defineAwsHttpSource({
			bindle: selected,
			applicationName: "web",
			environment: { HOBO_RESOURCE_0: physicalName },
			resolveStores: () => ({ events: value }),
			verifyBinding,
		});
	const request = () => new Request("https://app.test");
	expect((await source(arn, port).fetch(request())).status).toBe(200);
	for (const wrong of [
		"other",
		"arn:aws:dynamodb:us-east-1:111111111111:table/events",
		"arn:aws:dynamodb:us-west-2:000000000000:table/events",
	])
		expect((await source(wrong, port).fetch(request())).status).toBe(503);
	expect((await source(arn, { ...port }).fetch(request())).status).toBe(503);
	expect((await source(arn, new Proxy(port, {})).fetch(request())).status).toBe(
		503,
	);
	expect(
		(
			await source(arn, makePort(createAwsQueueAtomicStore(options))).fetch(
				request(),
			)
		).status,
	).toBe(503);
	expect((await source(arn, port, () => false).fetch(request())).status).toBe(
		503,
	);
	expect(() =>
		createAwsBindleApplication({
			bindle: selected,
			applicationName: "web",
			stores: { events: port },
			verifyBinding: (claim) =>
				claim.kind === "topic" && claim.topic === "wrong",
		}),
	).toThrow("not authorized");
});

it("permits only matching members of the same attested shared bus", async () => {
	const definition = bindle("bus-app", (b) => {
		const orders = b.topic().allow("publish");
		const dead = b.topic().allow("publish");
		return {
			orders,
			dead,
			web: b
				.web(() => () => new Response("ok"))
				.with(sessionReplay({ enabled: false }))
				.dependsOn(orders, dead),
		};
	});
	const selected = withAwsDynamoDurableTopicBus(definition, ["orders", "dead"]);
	const layer = localAwsLayer();
	const grant = {
		tableName: "dead",
		accountId: "000000000000",
		partition: "aws",
		region: "us-east-1",
		resourceEpoch: `sha256:${"a".repeat(64)}`,
		grantEpoch: `sha256:${"b".repeat(64)}`,
		allow: ["get", "set"] as const,
	};
	const make = (
		topic: string,
		extra: string,
		digest = "c",
		overrides = {},
		tenant = "tenant",
	) =>
		createAtomicTopicPort({
			store: createAwsTopicAtomicStore({
				grant: { ...grant, ...overrides },
				verify: () => true,
				layer,
			}),
			scope: { tenant, instance: "app" },
			topic,
			additionalTopics: [extra],
			semanticDigest: `sha256:${digest.repeat(64)}`,
			now: () => 1_000,
			authorize: () => true,
		});
	const orders = make("orders", "dead");
	const dead = make("dead", "orders");
	const arn = "arn:aws:dynamodb:us-east-1:000000000000:table/dead";
	const source = (
		values: { orders: typeof orders; dead: typeof dead },
		environment = { HOBO_RESOURCE_0: arn, HOBO_RESOURCE_1: arn },
	) =>
		defineAwsHttpSource({
			bindle: selected,
			applicationName: "web",
			environment,
			resolveStores: () => values,
			verifyBinding: () => true,
		});
	const request = () => new Request("https://app.test");
	expect((await source({ orders, dead }).fetch(request())).status).toBe(200);
	expect((await source({ orders, dead: orders }).fetch(request())).status).toBe(
		503,
	);
	expect(
		(
			await source({
				orders,
				dead: make("dead", "orders", "c", {}, "other-tenant"),
			}).fetch(request())
		).status,
	).toBe(503);
	expect(
		(await source({ orders, dead: make("dead", "other") }).fetch(request()))
			.status,
	).toBe(503);
	expect(
		(
			await source({ orders, dead: make("dead", "orders", "d") }).fetch(
				request(),
			)
		).status,
	).toBe(503);
	expect(
		(
			await source({
				orders,
				dead: make("dead", "orders", "c", {
					grantEpoch: `sha256:${"f".repeat(64)}`,
				}),
			}).fetch(request())
		).status,
	).toBe(503);
	expect(
		(
			await source(
				{ orders, dead },
				{
					HOBO_RESOURCE_0: arn,
					HOBO_RESOURCE_1:
						"arn:aws:dynamodb:us-east-1:000000000000:table/other",
				},
			).fetch(request())
		).status,
	).toBe(503);
	const split = "arn:aws:dynamodb:us-east-1:000000000000:table/split";
	for (const [ordersTable, deadTable] of [
		[split, arn],
		[arn, split],
	] as const)
		expect(
			(
				await source(
					{
						orders: make(
							"orders",
							"dead",
							"c",
							ordersTable === split ? { tableName: "split" } : {},
						),
						dead: make(
							"dead",
							"orders",
							"c",
							deadTable === split ? { tableName: "split" } : {},
						),
					},
					{ HOBO_RESOURCE_0: deadTable, HOBO_RESOURCE_1: ordersTable },
				).fetch(request())
			).status,
		).toBe(503);
	for (const other of [
		{ tableName: "split" },
		{ partition: "aws-us-gov" },
		{ accountId: "111111111111" },
		{ region: "us-west-2" },
	])
		expect(() =>
			createAwsBindleApplication({
				bindle: selected,
				applicationName: "web",
				stores: { orders: make("orders", "dead", "c", other), dead },
				verifyBinding: () => true,
			}),
		).toThrow("AWS topic bus tables must match");
});
