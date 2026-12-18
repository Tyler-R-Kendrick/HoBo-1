import { fileURLToPath } from "node:url";
import { Database } from "@alchemy.run/cloudflare/D1/Database";
import { Providers } from "@alchemy.run/cloudflare/Providers";
import { Worker } from "@alchemy.run/cloudflare/Workers/Worker";
import { mapBindleToAlchemy } from "@hobo/iac-alchemy";
import { inMemoryState, Stack } from "alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { expect, it } from "vitest";
import {
	previewMappedResources,
	stub,
	withPlanDirectory,
} from "../../../iac/alchemy/test/yard-plan.js";
import {
	cloudflareBindleMappers,
	describeCloudflarePrimitiveSupport,
} from "../src/cloudflare.js";
import { cloudflareD1DocumentMapper } from "../src/cloudflare-d1-document-mapper.js";
import { cloudflareD1DurableQueueMapper } from "../src/cloudflare-d1-queue-mapper.js";
import { cloudflareD1TopicBusMapper } from "../src/cloudflare-d1-topic-bus.js";
import { application } from "./fixtures/cloudflare-d1-worker-composition.js";
import { expectCompleteCloudflarePricing } from "./fixtures/cloudflare-financial-spec.js";
import { includedBindingCoverage } from "./included-binding-coverage.js";

it("reports the selected D1 operations and their host and budget limits", () => {
	const report = describeCloudflarePrimitiveSupport(
		[
			{ factory: "queue", allowVerbs: ["enqueue", "dequeue"] },
			{ factory: "topic", allowVerbs: ["publish", "subscribe"] },
			{ factory: "data", allowVerbs: ["read", "write", "query", "admin"] },
		],
		{
			queue: cloudflareD1DurableQueueMapper(),
			topic: cloudflareD1TopicBusMapper(["dead", "orders"]),
			data: cloudflareD1DocumentMapper(),
		},
	);
	for (const row of report) {
		expect(row).toMatchObject({
			status: "partial",
			resourceTypes: ["Cloudflare.D1Database"],
		});
		expect(row.reason).toContain("host");
		expect(row.reason).toContain("budget admission");
	}
	expect(
		report.find((row) => row.kind === "data")?.unsupportedOperations,
	).toEqual(["query", "admin"]);
	expect(
		report.find((row) => row.kind === "topic")?.supportedOperations,
	).toEqual(["publish", "subscribe"]);
	expect(
		report.find((row) => row.kind === "queue")?.supportedOperations,
	).toEqual(["enqueue", "dequeue"]);
});

it("requires pricing for every physical resource in a composed Worker", async () => {
	await withPlanDirectory("hobo-composed-plan-", async (dir) => {
		const main = fileURLToPath(
			new URL(
				"./fixtures/cloudflare-d1-worker-composition.ts",
				import.meta.url,
			),
		);
		const source = {
			resourceId: "web",
			resourceType: Worker.Type,
			bindleName: "shop",
			applicationName: "web",
			sourceKind: "worker",
			sourcePath: main,
		};
		const program = mapBindleToAlchemy(
			application,
			{
				...cloudflareBindleMappers({
					workerModules: { web: main },
					sourceFence: {
						sourceDigest: `sha256:${"a".repeat(64)}`,
						environmentDigest: `sha256:${"b".repeat(64)}`,
						proofRef: "host:test",
						verify: () => true,
					},
				}),
				queue: cloudflareD1DurableQueueMapper(),
				topic: cloudflareD1TopicBusMapper(["dead", "orders"]),
				data: cloudflareD1DocumentMapper(),
			},
			{ assessRequirements: () => ({ status: "supported" as const }) },
		);
		const workerProvider = stub(Worker as never);
		const providers = Layer.effect(
			Providers,
			Provider.collection([Database, Worker]),
		).pipe(Layer.provide(Layer.mergeAll(stub(Database), workerProvider)));
		const stack = Stack(
			"Demo",
			{ providers, state: inMemoryState() },
			program.pipe(Effect.map(() => ({}))),
		);
		const plan = await previewMappedResources({
			stack,
			dir,
			vendor: "cloudflare",
			productId: "synthetic",
			resources: [
				["dead", Database.Type],
				["jobs", Database.Type],
				["records", Database.Type],
				["web", Worker.Type],
			],
			expectedChanges: 4,
			composite: {
				proofRef: "host:test",
				environmentDigest: `sha256:${"b".repeat(64)}`,
				sourceRequirements: [source],
				verifyEnvironment: () => true,
				bindingFinancialCoverage: includedBindingCoverage([
					["web", ["HOBO_RESOURCE_0", "HOBO_RESOURCE_1", "HOBO_RESOURCE_3"]],
				]),
				verifyPlan: ({ scope, effects, sourceClaims, bindingCoverage }) =>
					scope.length === 4 &&
					effects.length === 0 &&
					sourceClaims.length === 1 &&
					bindingCoverage.length === 3,
			},
		});
		expect(
			plan.resources.map((resource) => resource.resourceId).sort(),
		).toEqual(["dead", "jobs", "records", "web"]);
		expectCompleteCloudflarePricing(plan, ["dead", "jobs", "records", "web"]);
	});
}, 120_000);
