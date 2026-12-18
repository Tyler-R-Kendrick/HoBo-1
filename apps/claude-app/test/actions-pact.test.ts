import { parseAction } from "@hobo/ui-widgets";
import { describe, expect, it } from "vitest";
import pact from "../contracts/actions.pact.json" with { type: "json" };
import { type ActionCaller, runAction } from "../src/index.js";

type Content =
	(typeof pact.interactions)[number]["request"]["contents"]["content"];

async function run(content: Content) {
	const answers = [...content.answers];
	const calls: unknown[] = [];
	const caller: ActionCaller = {
		callTool: async (server, tool, input) => {
			calls.push({ server, tool, input });
			const answer = answers.shift();
			if (!answer) throw new Error("No answer left for this call");
			if ("error" in answer) throw answer.error;
			return answer.result;
		},
	};
	const outcome = await runAction(caller, parseAction(content.action));
	return { calls, outcome };
}

describe("Claude app actions Pact", () => {
	for (const interaction of pact.interactions)
		it(interaction.description, async () => {
			const [answer] = interaction.response;
			if (!answer) throw new Error("The interaction needs a response");
			expect(await run(interaction.request.contents.content)).toEqual(
				answer.contents.content,
			);
		});
});
