import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { developerPricing, pricingUnavailable } from "@hobo/economics-pricing";
import { describe, expect, it } from "vitest";
import { decideQuotedDispatch } from "../../src/quoted-dispatch.js";
import {
	dispatchQuoteScenario,
	staleDispatchQuoteScenario,
} from "../../test/quoted-dispatch-fixtures.js";

const packageRoot = dirname(fileURLToPath(import.meta.url));
const pact = JSON.parse(
	readFileSync(join(packageRoot, "../pacts/quoted_dispatch.pact.json"), "utf8"),
);

describe("quote-based dispatch decision boundary consumer", () => {
	it("selects the minimum incremental billed quote", () => {
		const decision = decideQuotedDispatch({
			dispatchId: "quoted-dispatch-pact",
			category: "runner",
			objective: "min-incremental-billed",
			candidates: [
				{
					providerId: "expensive",
					scenario: dispatchQuoteScenario("expensive", "0.1"),
				},
				{
					providerId: "cheap",
					scenario: dispatchQuoteScenario("cheap", "0.09"),
				},
			],
		});
		const interaction = pact.interactions[0];

		expect(decision).toMatchObject(interaction.response.body);
	});

	it("returns structured rejection when quote evidence is stale", () => {
		const decision = decideQuotedDispatch({
			dispatchId: "quoted-dispatch-stale-pact",
			category: "runner",
			objective: "min-incremental-billed",
			candidates: [
				{ providerId: "stale", scenario: staleDispatchQuoteScenario("stale") },
			],
		});
		const interaction = pact.interactions[1];

		expect(decision).toMatchObject(interaction.response.body);
	});

	it("discloses supplied pricing and excludes unavailable pricing", () => {
		const decision = decideQuotedDispatch({
			dispatchId: "pricing-availability-pact",
			category: "runner",
			candidates: [
				{ providerId: "unpriced", pricing: pricingUnavailable("no model") },
				{
					providerId: "priced",
					pricing: developerPricing(
						{
							modelId: "my-contract",
							revision: "2",
							tenantId: "tenant-a",
							providerId: "priced",
							providerAccountRef: "priced",
							productId: "runner",
						},
						dispatchQuoteScenario("priced", "0.1"),
					),
				},
			],
		});
		expect(decision).toMatchObject(pact.interactions[2].response.body);
	});
});
