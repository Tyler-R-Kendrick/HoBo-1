import { createWidgetLibrary } from "@hobo/ui-widgets";
import { describe, expect, it } from "vitest";
import pact from "../contracts/compose.pact.json" with { type: "json" };
import { requestDashboard, type Sampler } from "../src/index.js";

const library = createWidgetLibrary(() => new Map());

function scriptedSampler(
	content: (typeof pact.interactions)[number]["request"]["contents"]["content"],
): Sampler {
	return async () => {
		if ("answer" in content && content.answer) return content.answer;
		throw "failure" in content ? content.failure : "no answer";
	};
}

describe("Claude app compose Pact", () => {
	for (const interaction of pact.interactions)
		it(interaction.description, async () => {
			const content = interaction.request.contents.content;
			const [answer] = interaction.response;
			if (!answer) throw new Error("The interaction needs a response");
			const outcome = await requestDashboard(
				scriptedSampler(content),
				library,
				content.request,
				content.servedTools,
			);
			const observed =
				outcome.kind === "composed"
					? outcome.composition.ok
						? {
								kind: outcome.kind,
								ok: true,
								widgetIds: outcome.composition.dashboard.widgets.map(
									(widget) => widget.id,
								),
							}
						: {
								kind: outcome.kind,
								ok: false,
								problems: outcome.composition.problems,
							}
					: outcome;
			expect(observed).toEqual(answer.contents.content);
		});
});
