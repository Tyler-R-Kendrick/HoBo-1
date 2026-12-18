import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
	DATA_STORE_PROVIDERS,
	engineOfDataStoreProvider,
} from "../src/data-stores.js";

describe("data store catalog", () => {
	it("maps known products to their engines and leaves unknown products unclassified", () => {
		expect(DATA_STORE_PROVIDERS).toContain("neon-postgres");
		expect(engineOfDataStoreProvider("neon-postgres")).toBe("postgres");
		expect(engineOfDataStoreProvider("cloudflare-d1")).toBe("sqlite");
		expect(engineOfDataStoreProvider("unregistered-provider")).toBe("other");
	});
});

const pact = JSON.parse(
	readFileSync(
		new URL("../contracts/data-store-engine.pact.json", import.meta.url),
		"utf8",
	),
);
describe("data store engine contract", () => {
	for (const interaction of pact.interactions) {
		it(interaction.description, () => {
			expect(
				engineOfDataStoreProvider(
					interaction.request.contents.content.provider,
				),
			).toBe(interaction.response[0].contents.content.engine);
		});
	}
});
