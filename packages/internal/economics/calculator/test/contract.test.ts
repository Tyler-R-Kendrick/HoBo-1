import { readFileSync } from "node:fs";
import { fromJsonString, toJson } from "@bufbuild/protobuf";
import { expect, it } from "vitest";
import { ComparisonRequestSchema } from "../src/_generated/calculator_pb.js";
import { parseComparisonRequest } from "../src/_generated/cue/data_models/parse.js";

it("preserves the comparison pact through the wire and CUE boundary", () => {
	const pact = JSON.parse(
		readFileSync(
			new URL("../contracts/pacts/compare.pact.json", import.meta.url),
			"utf8",
		),
	);
	for (const interaction of pact.interactions) {
		const body = parseComparisonRequest(interaction.request.body);
		const decoded = fromJsonString(
			ComparisonRequestSchema,
			JSON.stringify(body),
		);
		expect(
			toJson(ComparisonRequestSchema, decoded, { alwaysEmitImplicit: true }),
		).toEqual(body);
	}
});

import { CommercialRequestSchema } from "../src/_generated/calculator_pb.js";
import { parseCommercialRequest } from "../src/_generated/cue/data_models/parse.js";

it.each(["market", "wallet", "commitment"])(
	"preserves the %s commercial request on the wire",
	(name) => {
		const { interactions } = JSON.parse(
			readFileSync(
				new URL(`../contracts/pacts/${name}.pact.json`, import.meta.url),
				"utf8",
			),
		);
		for (const interaction of interactions) {
			const body = parseCommercialRequest(interaction.request.body);
			const decoded = fromJsonString(
				CommercialRequestSchema,
				JSON.stringify(body),
			);
			const roundTrip = toJson(CommercialRequestSchema, decoded, {
				alwaysEmitImplicit: true,
			});
			expect(parseCommercialRequest(roundTrip)).toMatchObject(body);
		}
	},
);
