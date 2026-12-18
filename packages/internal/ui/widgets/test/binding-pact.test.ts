import { describe, expect, it } from "vitest";
import pact from "../contracts/binding.pact.json" with { type: "json" };
import { bindDashboard, parseDashboard } from "../src/index.js";

describe("Claude app dashboard binding Pact", () => {
	for (const interaction of pact.interactions)
		it(interaction.description, () => {
			const { dashboard, servedTools } = interaction.request.contents.content;
			const [answer] = interaction.response;
			if (!answer) throw new Error("The interaction needs a response");
			const binding = bindDashboard(parseDashboard(dashboard), servedTools);
			expect(
				binding.ok
					? { ok: true }
					: { ok: false, unavailable: binding.unavailable },
			).toEqual(answer.contents.content);
		});
});
