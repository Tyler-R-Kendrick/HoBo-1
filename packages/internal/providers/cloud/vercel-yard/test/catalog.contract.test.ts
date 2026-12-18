import { expect, it } from "vitest";
import pact from "../contracts/pacts/catalog-identity.pact.json" with {
	type: "json",
};
import { Catalog } from "../src/index.js";

for (const interaction of pact.interactions) {
	it(interaction.description, () => {
		const { name, providerId, regions, contract } = Catalog(
			interaction.request.contents.content,
		);
		expect([{ name, providerId, regions, contract }]).toEqual(
			interaction.response.map((message) => message.contents.content),
		);
	});
}
