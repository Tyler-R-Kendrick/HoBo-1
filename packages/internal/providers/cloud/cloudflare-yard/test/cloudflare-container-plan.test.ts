import {
	Container,
	ContainerPlatform,
} from "@alchemy.run/cloudflare/Containers";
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
	withPlanDirectory,
} from "../../../iac/alchemy/test/yard-plan.js";
import { cloudflareContainerMapper } from "../src/cloudflare-container-mapper.js";

it("requires explicit pricing coverage for the mapped Cloudflare container", async () => {
	await withPlanDirectory("hobo-container-plan-", async (dir) => {
		const app = bindle("documents-app", (b) => ({
			records: b.container({
				image: `registry.example/worker@sha256:${"a".repeat(64)}`,
				endpoints: { metrics: { port: 8080 } },
			}),
		}));
		const program = mapBindleToAlchemy(
			app,
			{ container: cloudflareContainerMapper() },
			{ assessRequirements: () => ({ status: "supported" }) },
		);
		const providers = Layer.effect(
			Providers,
			Provider.collection([ContainerPlatform]),
		).pipe(
			Layer.provide(
				Provider.succeed(ContainerPlatform, {
					precreate: () => Effect.die(new Error("unexpected provider effect")),
					reconcile: () => Effect.die(new Error("unexpected provider effect")),
					delete: () => Effect.void,
				}),
			),
		);
		const stack = Stack(
			"Demo",
			{ providers, state: inMemoryState() },
			program.pipe(Effect.map(() => ({}))),
		);
		const plan = await previewMappedResources({
			stack,
			dir,
			vendor: "cloudflare",
			productId: "containers",
			resources: [["records", Container.Type]],
			expectedChanges: 1,
		});
		expect(plan.resources.map((resource) => resource.resourceId)).toEqual([
			"records",
		]);
		expectPricingCoverage(plan, [["records", "4"]], "containers");
	});
}, 30000);
