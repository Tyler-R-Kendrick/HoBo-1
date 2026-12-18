import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { type JsonObject, type JsonValue, toJson } from "@bufbuild/protobuf";
import { PricingCatalogSchema } from "@hobo/economics-pricing";
import { describe, expect, it } from "vitest";
import {
	parseProviderManifestJson,
	toCapabilityManifest,
	toPricingCatalog,
} from "../../src/index.js";

type Interaction = {
	readonly description: string;
	readonly request: { readonly body: JsonValue };
	readonly response: { readonly status: number; readonly body: JsonObject };
};

const pact = JSON.parse(
	readFileSync(
		fileURLToPath(
			new URL("../pacts/provider-manifest-lowering.pact.json", import.meta.url),
		),
		"utf8",
	),
) as { readonly interactions: readonly Interaction[] };

describe("provider manifest lowering boundary", () => {
	it.each(pact.interactions)("$description", ({ request, response }) => {
		const result = parseProviderManifestJson(request.body);
		if (!result.ok) {
			expect(response.status).toBe(422);
			expect({ issues: result.issues }).toMatchObject(response.body);
			return;
		}
		expect(response.status).toBe(200);
		const published = toCapabilityManifest(result.manifest);
		const billing = toPricingCatalog(result.manifest);
		expect({
			providerId: published.providerId,
			auth: published.auth,
			capabilities: published.capabilities,
			cost: published.cost,
			pricingCatalog:
				billing === undefined
					? null
					: toJson(PricingCatalogSchema, billing.catalog),
			unrated: billing?.unrated ?? [],
		}).toMatchObject(response.body);
	});
});
