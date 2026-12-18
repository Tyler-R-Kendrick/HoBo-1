import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { routingActor } from "../matching/routing/index.js";

it("binds the calculator winner to a receipt before processing the next signal", async () => {
	const { request, response } = JSON.parse(
		readFileSync(
			new URL("../contracts/pacts/routing.pact.json", import.meta.url),
			"utf8",
		),
	).interactions[0];
	const events: string[] = [];
	const actor = routingActor("checkout", "USD", {
		now: () => 100,
		journal: () => async (message) => {
			events.push(message.kind);
		},
		apply: async (action) => {
			events.push("apply");
			expect(action.plan.scenarios[0]?.routes[0]?.path).toEqual(
				response.body.path,
			);
			expect(action.plan.expectedMicros).toEqual(response.body.expectedMicros);
			return {
				revision: action.revision,
				evidence: action.evidence,
				outcome: "applied",
			};
		},
	});
	const first = actor.receive(request.body);
	request.body.revision++;
	request.body.network.limit = 1;
	const second = actor.receive(request.body);
	expect((await first).status).toEqual(response.body.status);
	expect((await second).status).toEqual("held");
	expect(events).toEqual(["reserve", "apply", "settle", "hold"]);
});
