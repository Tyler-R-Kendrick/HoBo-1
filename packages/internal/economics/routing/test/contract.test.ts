import { readFileSync } from "node:fs";
import { fromJsonString, toJson } from "@bufbuild/protobuf";
import { expect, it } from "vitest";
import { parseNetwork } from "../src/_generated/cue/data_models/parse.js";
import { NetworkSchema } from "../src/_generated/routing_pb.js";
import { route } from "../src/index.js";

const pact = JSON.parse(
	readFileSync(
		new URL("../contracts/pacts/network.pact.json", import.meta.url),
		"utf8",
	),
);
it("preserves the network pact through the Protobuf and CUE boundary", () => {
	for (const item of pact.interactions) {
		const body = parseNetwork(item.request.body);
		const result = route(body);
		expect(result.status).toEqual(item.response.body.status);
		expect(result.plan?.expectedMicros).toEqual(
			item.response.body.expectedMicros,
		);
		expect(
			toJson(
				NetworkSchema,
				fromJsonString(NetworkSchema, JSON.stringify(body)),
				{ alwaysEmitImplicit: true },
			),
		).toEqual(body);
	}
});
