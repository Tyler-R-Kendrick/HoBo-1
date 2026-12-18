import { readFileSync } from "node:fs";
import * as Schema from "effect/Schema";
import { expect, it } from "vitest";
import { IssuerBootstrapCompleted } from "../src/domain/identity/index.js";

const pact = JSON.parse(
	readFileSync(
		new URL("../contracts/pacts/issuer-bootstrap.pact.json", import.meta.url),
		"utf8",
	),
);
it("decodes the persisted bootstrap event payload in the consumer Pact", () => {
	const body = pact.interactions[0].response.body;
	const decode = Schema.decodeUnknownSync(IssuerBootstrapCompleted);
	expect(decode(body)).toMatchObject(body);
	expect(() => decode({ ...body, signingKeyFingerprint: "raw-key" })).toThrow();
});
