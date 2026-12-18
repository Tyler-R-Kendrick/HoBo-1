import { expect, it } from "vitest";
import boundary from "../contracts/boundary.pact.json" with { type: "json" };
import { buildEnvelope } from "../src/envelope.js";

it.each(boundary.interactions)("$description", ({ request, response }) => {
	const context = {
		cwd: "/project",
		projectDir: null,
		identity: null,
		clients: { readApi: "local", runtime: "local" },
	};
	expect(buildEnvelope({ ...request, context })).toMatchObject(response.body);
});
