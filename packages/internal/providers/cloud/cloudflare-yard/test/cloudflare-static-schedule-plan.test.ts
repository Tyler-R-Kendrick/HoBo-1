import { fileURLToPath } from "node:url";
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
	withPlanDirectory,
} from "../../../iac/alchemy/test/yard-plan.js";
import { cloudflareBindleMappers } from "../src/cloudflare.js";
import { cloudflareStaticScheduleMapper } from "../src/cloudflare-static-schedule.js";
import { expectCompleteCloudflarePricing } from "./fixtures/cloudflare-financial-spec.js";
import { application } from "./fixtures/cloudflare-scheduled-app.js";
import { includedBindingCoverage } from "./included-binding-coverage.js";

it("includes both scheduled and target Workers in financial admission", async () => {
	await withPlanDirectory("hobo-schedule-plan-", async (directory) => {
		const webMain = fileURLToPath(
			new URL("./fixtures/cloudflare-scheduled-app.ts", import.meta.url),
		);
		const tickMain = fileURLToPath(
			new URL("./fixtures/cloudflare-scheduled-worker.mjs", import.meta.url),
		);
		const fence = {
			sourceDigest: `sha256:${"a".repeat(64)}`,
			environmentDigest: `sha256:${"b".repeat(64)}`,
			proofRef: "host:schedule",
			verify: () => true,
		};
		const sourceRequirements = [
			{
				resourceId: "web",
				resourceType: Worker.Type,
				bindleName: "shop",
				applicationName: "web",
				sourceKind: "worker",
				sourcePath: webMain,
			},
			{
				resourceId: "tick",
				resourceType: Worker.Type,
				bindleName: "shop",
				applicationName: "tick",
				sourceKind: "cloudflare-scheduled-worker",
				sourcePath: tickMain,
			},
		];
		const program = mapBindleToAlchemy(
			application,
			{
				...cloudflareBindleMappers({
					workerModules: { web: webMain },
					sourceFence: fence,
				}),
				schedule: cloudflareStaticScheduleMapper({
					workerModules: { tick: tickMain },
					sourceFence: fence,
					verifyTarget: () => true,
				}),
			},
			{ assessRequirements: () => ({ status: "supported" as const }) },
		);
		const stub = Provider.succeed(Worker as never, {
			precreate: () => Effect.die(Error("unexpected provider effect")),
			reconcile: () => Effect.die(Error("unexpected provider effect")),
			delete: () => Effect.void,
		});
		const providers = Layer.effect(
			Providers,
			Provider.collection([Worker]),
		).pipe(Layer.provide(stub));
		const stack = Stack(
			"Demo",
			{ providers, state: inMemoryState() },
			program.pipe(Effect.map(() => ({}))),
		);
		const plan = await previewMappedResources({
			stack,
			dir: directory,
			vendor: "cloudflare",
			productId: "synthetic",
			resources: [
				["web", Worker.Type],
				["tick", Worker.Type],
			],
			expectedChanges: 2,
			composite: {
				proofRef: fence.proofRef,
				environmentDigest: fence.environmentDigest,
				sourceRequirements,
				verifyEnvironment: () => true,
				bindingFinancialCoverage: includedBindingCoverage([
					["tick", ["HOBO_SCHEDULE_TARGET"]],
				]),
				verifyPlan: ({ scope, sourceClaims, bindingCoverage }) =>
					scope.length === 2 &&
					sourceClaims.length === 2 &&
					bindingCoverage.length === 1 &&
					bindingCoverage[0]?.ownerId === "tick" &&
					bindingCoverage[0]?.bindingId === "HOBO_SCHEDULE_TARGET" &&
					bindingCoverage[0]?.coverage === "included",
			},
			sourceDigest: fence.sourceDigest,
		});
		expect(
			plan.resources.map((resource) => resource.resourceId).sort(),
		).toEqual(["tick", "web"]);
		expectCompleteCloudflarePricing(plan, ["tick", "web"]);
	});
}, 120_000);
