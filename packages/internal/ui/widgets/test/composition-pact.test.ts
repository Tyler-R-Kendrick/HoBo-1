import { describe, expect, it } from "vitest";
import pact from "../contracts/composition.pact.json" with { type: "json" };
import { composeDashboard, createWidgetLibrary } from "../src/index.js";

const library = createWidgetLibrary(() => new Map());

describe("Claude app dashboard composition Pact", () => {
	for (const interaction of pact.interactions)
		it(interaction.description, () => {
			const { program, servedTools } = interaction.request.contents.content;
			const [answer] = interaction.response;
			if (!answer) throw new Error("The interaction needs a response");
			expect(composeDashboard(library, program, servedTools)).toEqual(
				answer.contents.content,
			);
		});
});
