import { fileURLToPath } from "node:url";
import { Providers } from "@alchemy.run/cloudflare/Providers";
import { Worker } from "@alchemy.run/cloudflare/Workers/Worker";
import { mapBindleToAlchemy } from "@hobo/iac-alchemy";
import { existingExternalConnection } from "@hobo/iac-alchemy/existing-connection";
import { inMemoryState, Stack } from "alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { expect, it } from "vitest";
import {
	previewMappedResources,
	withPlanDirectory,
} from "../../../iac/alchemy/test/yard-plan.js";
import { cloudflareBindleMappers } from "../src/cloudflare.js";
import { application } from "./fixtures/cloudflare-external-worker.js";
import { expectCompleteCloudflarePricing } from "./fixtures/cloudflare-financial-spec.js";
import { includedBindingCoverage } from "./included-binding-coverage.js";

it("accounts for both the Worker and external service before either effect", async () => {
	await withPlanDirectory("hobo-cf-external-budget-", async (directory) => {
		let checks = 0;
		const external = existingExternalConnection("Example.Catalog", {
			timeoutMs: 3000,
			verify: () => true,
			check: Effect.sync(() => {
				checks++;
			}),
		});
		const main = fileURLToPath(
			new URL("./fixtures/cloudflare-external-worker.ts", import.meta.url),
		);
		const source = {
			resourceId: "web",
			resourceType: Worker.Type,
			bindleName: "shop",
			applicationName: "web",
			sourceKind: "worker",
			sourcePath: main,
		};
		const mapped = mapBindleToAlchemy(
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
				external: external.mapping,
			},
			{ assessRequirements: () => ({ status: "supported" }) },
		);
		/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion */
		const workerResource = Worker as never;
		/* oxlint-enable anti-slop/require-safety-comment-for-type-assertion */
		const worker = Provider.succeed<Worker>(workerResource, {
			precreate: () => Effect.die(new Error("unexpected Worker effect")),
			reconcile: () => Effect.die(new Error("unexpected Worker effect")),
			delete: () => Effect.void,
		});
		const providers = Layer.merge(
			external.providers(),
			Layer.effect(Providers, Provider.collection([Worker])).pipe(
				Layer.provide(worker),
			),
		);
		const stack = Stack(
			"Demo",
			{ providers, state: inMemoryState() },
			mapped.pipe(Effect.map(() => ({}))),
		);
		const plan = await previewMappedResources({
			stack,
			dir: directory,
			vendor: "cloudflare",
			productId: "synthetic",
			expectedChanges: 2,
			resources: ["catalog", "web"].map((resourceId) => [
				resourceId,
				resourceId === "web" ? Worker.Type : "Example.Catalog",
			]),
			composite: {
				proofRef: "host:test",
				environmentDigest: `sha256:${"b".repeat(64)}`,
				sourceRequirements: [source],
				verifyEnvironment: () => true,
				bindingFinancialCoverage: includedBindingCoverage([
					["web", ["HOBO_RESOURCE_0"]],
				]),
				verifyPlan: ({ scope, effects, sourceClaims, bindingCoverage }) =>
					bindingCoverage.length === 1 &&
					scope.length === 2 &&
					effects.length === 1 &&
					effects[0]?.kind === "expression" &&
					effects[0].type === "ApplyExpr" &&
					effects[0].fingerprint ===
						"sha256:754682fda93b2a93d011212ab2e0746c262aa9e5de35f5d41f9dc4a073f4d7bb" &&
					sourceClaims.length === 1,
			},
		});
		expect(checks).toBe(0);
		expect(
			plan.resources.map((resource) => resource.resourceId).sort(),
		).toEqual(["catalog", "web"]);
		expectCompleteCloudflarePricing(plan, ["catalog", "web"]);
	});
}, 120_000);
