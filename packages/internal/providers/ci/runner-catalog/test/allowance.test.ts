import { expect, it } from "vitest";
import contract from "../contracts/allowance.pact.json" with { type: "json" };
import { providerFreeRunnerMinutes } from "../src/provider-allocation.js";

for (const { description, request, response } of contract.interactions) {
	it(description, () => {
		const { provider, runsOn, remainingBaseMinutes } = request.contents.content;
		if (provider !== "blacksmith" && provider !== "depot") {
			throw new Error(`unsupported fixture provider ${provider}`);
		}
		expect({
			runnerMinutes: providerFreeRunnerMinutes({
				provider,
				runsOn,
				remainingBaseMinutes,
			}),
		}).toEqual(response[0]?.contents.content);
	});
}
