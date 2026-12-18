import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseAuthAdapterDescriptor } from "../src/index.js";

const pact = JSON.parse(
	readFileSync(
		new URL("../contracts/pacts/adapter-descriptor.pact.json", import.meta.url),
		"utf8",
	),
);
describe("identity adapter descriptor", () => {
	it("loads a separately defined issuer's Pact response", () => {
		const body = pact.interactions[0].response.body;
		const adapter = parseAuthAdapterDescriptor(body);
		expect(adapter).toEqual(body);
		expect(adapter.id).toBe("team-issuer");
		expect(() =>
			parseAuthAdapterDescriptor({ ...body, contract: "unknown-contract" }),
		).toThrow(/contract/);
		expect(() =>
			parseAuthAdapterDescriptor({ ...body, requiredPorts: [false] }),
		).toThrow(/ports/);
	});
});
