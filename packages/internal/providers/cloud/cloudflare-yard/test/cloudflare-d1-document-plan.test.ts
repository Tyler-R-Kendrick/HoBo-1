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
	cloudflareD1DocumentMapper,
	withCloudflareD1Document,
} from "../src/cloudflare-d1-document-mapper.js";

it("requires explicit pricing coverage for the mapped D1 document store", async () => {
	await withPlanDirectory("hobo-document-plan-", async (dir) => {
		const app = bindle("documents-app", (b) => ({
			records: b.data().allow("read", "write"),
		}));
		const program = mapBindleToAlchemy(
			withCloudflareD1Document(app, { records: true }),
			{ data: cloudflareD1DocumentMapper() },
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
			resources: [["records", Database.Type]],
			expectedChanges: 1,
		});
		expect(plan.resources.map((resource) => resource.resourceId)).toEqual([
			"records",
		]);
		expectPricingCoverage(plan, [["records", "4"]], "d1");
	});
}, 30000);
