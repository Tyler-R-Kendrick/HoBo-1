import { fromJson, toJson } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";
import pact from "../contracts/selection.pact.json" with { type: "json" };
import {
	parseSecretStoreEvidence,
	parseSecretStoreOffer,
	SecretStoreEvidenceSchema,
	SecretStoreOfferSchema,
	SecretStoreSelectionSchema,
	selectSecretStore,
} from "../src/index.js";

describe("deploy secret-store selection Pact", () => {
	for (const interaction of pact.interactions)
		it(interaction.description, () => {
			const { offers, evidence, now } = interaction.request.contents.content;
			const [answer] = interaction.response;
			if (!answer) throw new Error("The interaction needs a response");
			const expected = answer.contents.content;
			const select = () =>
				selectSecretStore({
					offers: offers.map((offer) =>
						parseSecretStoreOffer(fromJson(SecretStoreOfferSchema, offer)),
					),
					evidence: evidence.map((entry) =>
						parseSecretStoreEvidence(
							fromJson(SecretStoreEvidenceSchema, entry),
						),
					),
					now: new Date(now),
				});
			if ("code" in expected) {
				expect(select).toThrowError(
					expect.objectContaining({ code: expected.code }),
				);
			} else {
				expect(toJson(SecretStoreSelectionSchema, select().selection)).toEqual(
					expected,
				);
			}
		});
});
