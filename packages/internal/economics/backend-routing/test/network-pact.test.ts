import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { parseNetwork, selectNetworkTarget } from "../src/network.js";

it("binds the quoted checkout backend and every outage target to the original offers", () => {
	const pact = JSON.parse(
		readFileSync(
			new URL("../contracts/network.pact.json", import.meta.url),
			"utf8",
		),
	);
	for (const { request, response } of pact.interactions) {
		const network = parseNetwork(request.body);
		const offers = new Map(
			network.resources.map((r) => [
				r.id,
				{
					target: { id: r.id },
					endpointUrl: "https://example.test",
					remainingCreditsMicros: 50,
					estimatedMonthlyCostMicros: 150,
					healthy: true,
				},
			]),
		);
		const choice = selectNetworkTarget(network, offers);
		expect(choice.selected).toBe(offers.get(response.body.primary));
		expect(choice.contingencies?.map((c) => c.offer?.target.id)).toEqual(
			response.body.targets,
		);
	}
});
