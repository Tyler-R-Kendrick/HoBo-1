import { expect, it } from "vitest";
import boundary from "../contracts/boundary.pact.json" with { type: "json" };
import { createFixtureSession } from "../src/session.js";

it.each(boundary.interactions)("$description", ({ request, response }) => {
	expect(createFixtureSession(request)).toMatchObject(response.body);
});
