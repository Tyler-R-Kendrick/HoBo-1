import { fileURLToPath } from "node:url";
import {
	type AlchemyBindleMapping,
	describeAlchemyPrimitiveSupport,
	mapBindleToAlchemy,
} from "@hobo/iac-alchemy";
import { alchemySourceFor } from "@hobo/iac-alchemy/adapter-support";
import { AlchemyContext } from "alchemy/AlchemyContext";
import * as Output from "alchemy/Output";
import { StackContext } from "alchemy/StackContext";
import { Stage } from "alchemy/Stage";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import { sessionReplay } from "../../../../core/bindles/src/session-replay.js";
import { CATALOG_ROWS } from "../../../../core/bindles/src/types.js";
import { testStack } from "../../../../testing/conformance/test/stack-fixture.js";
import {
	awsKmsCryptographyMappers,
	withAwsKmsCryptography,
} from "../src/aws-cryptography-mapper.js";
import {
	awsHttpBindleMappers,
	awsWebFunctionSource,
} from "../src/aws-http-mapper.js";
import { defineAwsHttpSource } from "../src/aws-http-source.js";
import {
	awsDynamoKvBindleMappers,
	withAwsDynamoKv,
} from "../src/aws-kv-mapper.js";
import {
	awsSnsNotificationMappers,
	withAwsSnsNotification,
} from "../src/aws-notification-mapper.js";
import {
	awsDynamoDurableQueueMappers,
	withAwsDynamoDurableQueue,
} from "../src/aws-queue-mapper.js";
import { awsS3BindleMappers, withAwsS3 } from "../src/aws-s3-mapper.js";
import {
	awsVersionedSecretBindleMappers,
	withAwsVersionedSecret,
} from "../src/aws-secret-mapper.js";
import {
	awsDynamoDurableTopicBusMappers,
	withAwsDynamoDurableTopicBus,
} from "../src/aws-topic-bus-mapper.js";
import {
	awsDynamoDurableTopicMappers,
	withAwsDynamoDurableTopic,
} from "../src/aws-topic-mapper.js";
import { httpFixture } from "./http-fixture.js";

function fixture() {
	const neutral = bindle("shop", (b) => {
		const sessions = b.kv().allow("get");
		const objects = b.bucket().allow("read");
		return {
			sessions,
			objects,
			web: b
				.web(() => () => new Response("ok"))
				.with(sessionReplay({ enabled: false }))
				.dependsOn(sessions, objects),
		};
	});
	const selected = withAwsS3(withAwsDynamoKv(neutral, { sessions: true }), {
		objects: true,
	});
	const source = defineAwsHttpSource({
		bindle: selected,
		applicationName: "web",
		environment: {},
		resolveStores: () => ({}),
		verifyBinding: () => true,
	});
	const main = fileURLToPath(import.meta.url);
	let authorized = true;
	let sourceAuthorized = true;
	const fence = {
		sourceDigest: `sha256:${"a".repeat(64)}`,
		environmentDigest: `sha256:${"b".repeat(64)}`,
		proofRef: "host:test",
		verify: () => authorized,
	};
	const checks: {
		authType: string;
		maxEnvironments: number;
		rateLimit: number;
	}[] = [];
	const options = {
		source,
		main,
		authType: "IamAuth" as const,
		maxEnvironments: 2,
		rateLimit: 100,
		sourceFence: fence,
		verifySource: (claim: {
			source: typeof source;
			authType: string;
			maxEnvironments: number;
			rateLimit: number;
		}) => {
			checks.push({
				authType: claim.authType,
				maxEnvironments: claim.maxEnvironments,
				rateLimit: claim.rateLimit,
			});
			return sourceAuthorized && claim.source === source;
		},
	};
	const mappers = awsHttpBindleMappers(
		options,
		awsS3BindleMappers(awsDynamoKvBindleMappers()),
	);
	const stack = {
		name: "Shop",
		stage: "test",
		resources: {},
		bindings: {},
		actions: {},
	};
	const run = () =>
		Effect.runPromise(
			mapBindleToAlchemy(selected, mappers, {
				assessRequirements: () => ({ status: "supported" as const }),
			}).pipe(
				Effect.provideService(StackContext, stack),
				Effect.provideService(Stage, "test"),
				Effect.provideService(AlchemyContext, {
					dotAlchemy: "/tmp",
					dev: false,
					adopt: false,
				}),
			) as Effect.Effect<AlchemyBindleMapping>,
		);
	return {
		selected,
		source,
		options,
		checks,
		main,
		run,
		revoke: () => {
			authorized = false;
		},
		revokeSource: () => {
			sourceAuthorized = false;
		},
	};
}

describe("AWS Alchemy HTTP application mapping", () => {
	it("maps an HTTP-served UI to a WebFunction and rejects unsupported UI operations", async () => {
		const definition = bindle("shop", (b) => ({
			panel: b
				.ui(() => () => new Response("ui works"))
				.with(sessionReplay({ enabled: false })),
		}));
		const source = defineAwsHttpSource({
			bindle: definition,
			applicationName: "panel",
			environment: {},
			resolveStores: () => ({}),
			verifyBinding: () => true,
		});
		const mappers = awsHttpBindleMappers(
			httpFixture(source, fileURLToPath(import.meta.url)),
		);
		const support = describeAlchemyPrimitiveSupport(CATALOG_ROWS, mappers).find(
			(entry) => entry.kind === "ui",
		);
		expect(support).toMatchObject({
			status: "partial",
			supportedOperations: [],
			unsupportedOperations: ["render", "drive"],
			resourceTypes: ["AWS.Lambda.WebFunction"],
		});
		const mapped = await Effect.runPromise(
			mapBindleToAlchemy(definition, mappers, {
				assessRequirements: () => ({ status: "supported" as const }),
			}).pipe(
				Effect.provideService(StackContext, testStack("Shop")),
				Effect.provideService(Stage, "test"),
				Effect.provideService(AlchemyContext, {
					dotAlchemy: "/tmp",
					dev: false,
					adopt: false,
				}),
			) as Effect.Effect<AlchemyBindleMapping>,
		);
		expect(mapped.primary.panel?.Type).toBe("AWS.Lambda.WebFunction");
		expect(
			await (await source.fetch(new Request("https://app.test/"))).text(),
		).toBe("ui works");
		for (const operation of ["render", "drive"] as const) {
			const unsupported = bindle("shop", (b) => ({
				panel: b
					.ui(() => () => new Response())
					.allow(operation)
					.with(sessionReplay({ enabled: false })),
			}));
			expect(() =>
				mapBindleToAlchemy(unsupported, mappers, {
					assessRequirements: () => ({ status: "supported" as const }),
				}),
			).toThrow(`does not support operation ${operation}`);
		}
	});

	it("connects a mapped queue table to its consuming WebFunction", async () => {
		const definition = bindle("jobs-app", (b) => {
			const jobs = b.queue().allow("enqueue", "dequeue");
			return {
				jobs,
				web: b
					.web(() => () => new Response("ok"))
					.with(sessionReplay({ enabled: false }))
					.dependsOn(jobs),
			};
		});
		const selected = withAwsDynamoDurableQueue(definition, { jobs: true });
		const source = defineAwsHttpSource({
			bindle: selected,
			applicationName: "web",
			environment: {},
			resolveStores: () => ({}),
			verifyBinding: () => true,
		});
		const main = fileURLToPath(import.meta.url);
		const mappers = awsHttpBindleMappers(
			httpFixture(source, main),
			awsDynamoDurableQueueMappers(),
		);
		const mapped = await Effect.runPromise(
			mapBindleToAlchemy(selected, mappers, {
				assessRequirements: () => ({ status: "supported" as const }),
			}).pipe(
				Effect.provideService(StackContext, testStack("Shop")),
				Effect.provideService(Stage, "test"),
				Effect.provideService(AlchemyContext, {
					dotAlchemy: "/tmp",
					dev: false,
					adopt: false,
				}),
			) as Effect.Effect<AlchemyBindleMapping>,
		);
		expect(mapped.primary.jobs?.Type).toBe("AWS.DynamoDB.Table");
		const web = mapped.primary.web;
		if (!web) throw Error("missing web function");
		expect(web.Type).toBe("AWS.Lambda.WebFunction");
		expect(
			Object.keys(Output.resolveUpstream(web.Props.env.HOBO_RESOURCE_0)),
		).toEqual(["jobs"]);
	});
	it("connects a mapped topic table to its consuming WebFunction", async () => {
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
		const source = defineAwsHttpSource({
			bindle: selected,
			applicationName: "web",
			environment: {},
			resolveStores: () => ({}),
			verifyBinding: () => true,
		});
		const main = fileURLToPath(import.meta.url);
		const mappers = awsHttpBindleMappers(
			httpFixture(source, main),
			awsDynamoDurableTopicMappers(),
		);
		const mapped = await Effect.runPromise(
			mapBindleToAlchemy(selected, mappers, {
				assessRequirements: () => ({ status: "supported" as const }),
			}).pipe(
				Effect.provideService(StackContext, testStack("Shop")),
				Effect.provideService(Stage, "test"),
				Effect.provideService(AlchemyContext, {
					dotAlchemy: "/tmp",
					dev: false,
					adopt: false,
				}),
			) as Effect.Effect<AlchemyBindleMapping>,
		);
		expect(mapped.primary.events?.Type).toBe("AWS.DynamoDB.Table");
		const web = mapped.primary.web;
		if (!web) throw Error("missing web function");
		expect(web.Type).toBe("AWS.Lambda.WebFunction");
		expect(
			Object.keys(Output.resolveUpstream(web.Props.env.HOBO_RESOURCE_0)),
		).toEqual(["events"]);
	});
	it("connects shared topic publishers and subscribers to one mapped WebFunction table", async () => {
		const definition = bindle("bus-app", (b) => {
			const orders = b.topic().allow("publish", "subscribe");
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
		const selected = withAwsDynamoDurableTopicBus(definition, [
			"orders",
			"dead",
		]);
		const source = defineAwsHttpSource({
			bindle: selected,
			applicationName: "web",
			environment: {},
			resolveStores: () => ({}),
			verifyBinding: () => true,
		});
		const mappers = awsHttpBindleMappers(
			httpFixture(source, fileURLToPath(import.meta.url)),
			awsDynamoDurableTopicBusMappers(["orders", "dead"]),
		);
		expect(
			describeAlchemyPrimitiveSupport(CATALOG_ROWS, mappers).find(
				(entry) => entry.kind === "topic",
			),
		).toMatchObject({
			supportedOperations: ["publish", "subscribe"],
			unsupportedOperations: [],
		});
		const mapped = await Effect.runPromise(
			mapBindleToAlchemy(selected, mappers, {
				assessRequirements: () => ({ status: "supported" as const }),
			}).pipe(
				Effect.provideService(StackContext, testStack("Shop")),
				Effect.provideService(Stage, "test"),
				Effect.provideService(AlchemyContext, {
					dotAlchemy: "/tmp",
					dev: false,
					adopt: false,
				}),
			) as Effect.Effect<AlchemyBindleMapping>,
		);
		expect(mapped.primary.orders).toBe(mapped.primary.dead);
		expect(mapped.resources).toHaveLength(2);
		const web = mapped.primary.web;
		if (!web) throw Error("missing web function");
		expect(
			Object.keys(Output.resolveUpstream(web.Props.env.HOBO_RESOURCE_0)),
		).toEqual(["dead"]);
		expect(
			Object.keys(Output.resolveUpstream(web.Props.env.HOBO_RESOURCE_1)),
		).toEqual(["dead"]);
	});

	it("connects a mapped cryptography key to its consuming WebFunction", async () => {
		const definition = bindle("crypto-app", (b) => {
			const key = b.crypto().allow("encrypt", "decrypt");
			return {
				key,
				web: b
					.web(() => () => new Response("ok"))
					.with(sessionReplay({ enabled: false }))
					.dependsOn(key),
			};
		});
		const selected = withAwsKmsCryptography(definition, { key: true });
		const source = defineAwsHttpSource({
			bindle: selected,
			applicationName: "web",
			environment: {},
			resolveStores: () => ({}),
			verifyBinding: () => true,
		});
		const main = fileURLToPath(import.meta.url);
		const mappers = awsHttpBindleMappers(
			httpFixture(source, main),
			awsKmsCryptographyMappers(),
		);
		const mapped = await Effect.runPromise(
			mapBindleToAlchemy(selected, mappers, {
				assessRequirements: () => ({ status: "supported" as const }),
			}).pipe(
				Effect.provideService(StackContext, testStack("Shop")),
				Effect.provideService(Stage, "test"),
				Effect.provideService(AlchemyContext, {
					dotAlchemy: "/tmp",
					dev: false,
					adopt: false,
				}),
			) as Effect.Effect<AlchemyBindleMapping>,
		);
		expect(mapped.primary.key?.Type).toBe("AWS.KMS.Key");
		const web = mapped.primary.web;
		if (!web) throw Error("missing web function");
		expect(web.Type).toBe("AWS.Lambda.WebFunction");
		expect(
			Object.keys(Output.resolveUpstream(web.Props.env.HOBO_RESOURCE_0)),
		).toEqual(["key"]);
	});
	it("connects a mapped notification topic to its consuming WebFunction", async () => {
		const definition = bindle("alerts-app", (b) => {
			const alerts = b.notify().allow("send");
			return {
				alerts,
				web: b
					.web(() => () => new Response("ok"))
					.with(sessionReplay({ enabled: false }))
					.dependsOn(alerts),
			};
		});
		const selected = withAwsSnsNotification(definition, { alerts: true });
		const source = defineAwsHttpSource({
			bindle: selected,
			applicationName: "web",
			environment: {},
			resolveStores: () => ({}),
			verifyBinding: () => true,
		});
		const main = fileURLToPath(import.meta.url);
		const mappers = awsHttpBindleMappers(
			httpFixture(source, main),
			awsSnsNotificationMappers(),
		);
		const mapped = await Effect.runPromise(
			mapBindleToAlchemy(selected, mappers, {
				assessRequirements: () => ({ status: "supported" as const }),
			}).pipe(
				Effect.provideService(StackContext, testStack("Shop")),
				Effect.provideService(Stage, "test"),
				Effect.provideService(AlchemyContext, {
					dotAlchemy: "/tmp",
					dev: false,
					adopt: false,
				}),
			) as Effect.Effect<AlchemyBindleMapping>,
		);
		expect(mapped.primary.alerts?.Type).toBe("AWS.SNS.Topic");
		const web = mapped.primary.web;
		if (!web) throw Error("missing web function");
		expect(web.Type).toBe("AWS.Lambda.WebFunction");
		expect(
			Object.keys(Output.resolveUpstream(web.Props.env.HOBO_RESOURCE_0)),
		).toEqual(["alerts"]);
	});
	it("maps an attested application and its exact dependencies to an Alchemy WebFunction", async () => {
		const f = fixture();
		const mapped = await f.run();
		expect(
			mapped.resources.map((resource) => [resource.FQN, resource.Type]).sort(),
		).toEqual([
			["objects", "AWS.S3.Bucket"],
			["sessions", "AWS.DynamoDB.Table"],
			["web", "AWS.Lambda.WebFunction"],
		]);
		const web = mapped.primary.web;
		if (!web) throw new Error("missing web function");
		expect(web.Props).toMatchObject({
			main: f.main,
			authType: "IamAuth",
			maxConcurrencyPerEnvironment: 32,
			maxEnvironments: 2,
			rateLimit: 100,
		});
		expect(Object.keys(web.Props.env).sort()).toEqual([
			"HOBO_RESOURCE_0",
			"HOBO_RESOURCE_1",
		]);
		expect(
			Object.keys(Output.resolveUpstream(web.Props.env.HOBO_RESOURCE_0)),
		).toEqual(["objects"]);
		expect(
			Object.keys(Output.resolveUpstream(web.Props.env.HOBO_RESOURCE_1)),
		).toEqual(["sessions"]);
		expect(f.checks.length).toBeGreaterThan(0);
		expect(
			f.checks.every(
				(claim) =>
					claim.authType === "IamAuth" &&
					claim.maxEnvironments === 2 &&
					claim.rateLimit === 100,
			),
		).toBe(true);
		expect(alchemySourceFor(web)?.claim).toMatchObject(
			awsWebFunctionSource("shop", "web", f.main),
		);
		f.revoke();
		const binding = alchemySourceFor(web);
		expect(binding?.verify(binding.claim)).toBe(false);
	});
	it("binds the actual Alchemy secret ARN into a WebFunction", async () => {
		const neutral = bindle("shop", (b) => {
			const credentials = b.secret().allow("access");
			return {
				credentials,
				web: b
					.web(() => () => new Response("ok"))
					.with(sessionReplay({ enabled: false }))
					.dependsOn(credentials),
			};
		});
		const selected = withAwsVersionedSecret(neutral, { credentials: true });
		const source = defineAwsHttpSource({
			bindle: selected,
			applicationName: "web",
			environment: {},
			resolveStores: () => ({}),
			verifyBinding: () => true,
		});
		const main = fileURLToPath(import.meta.url);
		const mappers = awsHttpBindleMappers(
			httpFixture(source, main),
			awsVersionedSecretBindleMappers(),
		);
		const mapped = await Effect.runPromise(
			mapBindleToAlchemy(selected, mappers, {
				assessRequirements: () => ({ status: "supported" as const }),
			}).pipe(
				Effect.provideService(StackContext, testStack("Shop")),
				Effect.provideService(Stage, "test"),
				Effect.provideService(AlchemyContext, {
					dotAlchemy: "/tmp",
					dev: false,
					adopt: false,
				}),
			) as Effect.Effect<AlchemyBindleMapping>,
		);
		expect(mapped.primary.credentials?.Type).toBe("AWS.SecretsManager.Secret");
		const web = mapped.primary.web;
		if (!web) throw new Error("missing web function");
		expect(
			Object.keys(Output.resolveUpstream(web.Props.env.HOBO_RESOURCE_0)),
		).toEqual(["credentials"]);
	});
	it("rechecks the source binding as well as the artifact fence after mapping", async () => {
		const f = fixture();
		const mapped = await f.run();
		const web = mapped.primary.web;
		if (!web) throw new Error("missing web function");
		const binding = alchemySourceFor(web);
		if (!binding) throw new Error("missing source claim");
		f.revokeSource();
		expect(binding.verify(binding.claim)).toBe(false);
	});
	it("requires valid explicit endpoint scaling and rate limits", () => {
		const f = fixture();
		for (const maxEnvironments of [0, 1, 10_001, Number.POSITIVE_INFINITY]) {
			expect(() =>
				awsHttpBindleMappers({ ...f.options, maxEnvironments }),
			).toThrow("scaling limits");
		}
		for (const rateLimit of [-1, 1, 101, 10_001, Number.NaN]) {
			expect(() => awsHttpBindleMappers({ ...f.options, rateLimit })).toThrow(
				"scaling limits",
			);
		}
	});
	it("refuses to map after source authority is revoked", async () => {
		const f = fixture();
		f.revoke();
		expect(() => f.run()).toThrow("did not verify");
	});
});

it("maps an HTTP document dependency to a DynamoDB table and Lambda WebFunction", async () => {
	const { awsDynamoDocumentTableMappers, withAwsDynamoDocumentTable } =
		await import("../src/aws-document-mapper.js");
	const definition = bindle("shop", (b) => {
		const records = b.data().allow("read", "write");
		return {
			records,
			web: b
				.web(() => () => new Response("ok"))
				.with(sessionReplay({ enabled: false }))
				.dependsOn(records),
		};
	});
	const selected = withAwsDynamoDocumentTable(definition, { records: true });
	const source = defineAwsHttpSource({
		bindle: selected,
		applicationName: "web",
		environment: {},
		resolveStores: () => ({}),
		verifyBinding: () => true,
	});
	const mappers = awsHttpBindleMappers(
		httpFixture(source, fileURLToPath(import.meta.url)),
		awsDynamoDocumentTableMappers<
			import("../src/aws-http-runtime.js").AwsHttpEntrypoint,
			unknown
		>(),
	);
	const dataSupport = describeAlchemyPrimitiveSupport(
		CATALOG_ROWS,
		mappers,
	).find((entry) => entry.kind === "data");
	expect(dataSupport).toMatchObject({
		status: "partial",
		resourceTypes: ["AWS.DynamoDB.Table"],
		supportedOperations: ["read", "write"],
		unsupportedOperations: ["query", "admin"],
	});
	const mapping = await Effect.runPromise(
		mapBindleToAlchemy(selected, mappers, {
			assessRequirements: () => ({ status: "supported" as const }),
		}).pipe(
			Effect.provideService(StackContext, testStack("shop")),
			Effect.provideService(Stage, "test"),
			Effect.provideService(AlchemyContext, {
				dotAlchemy: "/tmp",
				dev: false,
				adopt: false,
			}),
		) as Effect.Effect<AlchemyBindleMapping>,
	);
	expect(mapping.primary.records?.Type).toBe("AWS.DynamoDB.Table");
	const web = mapping.primary.web;
	expect(web?.Type).toBe("AWS.Lambda.WebFunction");
	if (!web) throw new Error("web function missing");
	expect(
		Object.keys(Output.resolveUpstream(web.Props.env.HOBO_RESOURCE_0)),
	).toEqual(["records"]);
});

it("rejects HTTP document operations outside the selected mapper profile", async () => {
	const { withAwsDynamoDocumentTable } = await import(
		"../src/aws-document-mapper.js"
	);
	for (const operation of ["query", "admin"] as const) {
		const definition = bindle("shop", (b) => {
			const records = b.data().allow(operation);
			return {
				records,
				web: b
					.web(() => () => new Response("ok"))
					.with(sessionReplay({ enabled: false }))
					.dependsOn(records),
			};
		});
		const selected = withAwsDynamoDocumentTable(definition, { records: true });
		expect(() =>
			defineAwsHttpSource({
				bindle: selected,
				applicationName: "web",
				environment: {},
				resolveStores: () => ({}),
				verifyBinding: () => true,
			}),
		).toThrow("operation is unsupported");
	}
});
