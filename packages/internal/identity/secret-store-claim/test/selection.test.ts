import { create } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";
import offerFields from "../data-models/fixtures/valid/team-offer.json" with {
	type: "json",
};
import {
	parseSecretStoreEvidence,
	parseSecretStoreOffer,
	SecretStoreEvidenceSchema,
	SecretStoreOfferSchema,
	selectSecretStore,
} from "../src/index.js";

describe("caller-supplied stores", () => {
	it("routes an independently supplied offer and preserves the secretless runtime requirement", () => {
		const route = (runtimeAuth: string) =>
			selectSecretStore({
				offers: [
					parseSecretStoreOffer(
						create(SecretStoreOfferSchema, { ...offerFields, runtimeAuth }),
					),
				],
				evidence: [
					parseSecretStoreEvidence(
						create(SecretStoreEvidenceSchema, {
							kind: offerFields.kind,
							available: true,
						}),
					),
				],
				now: new Date("2026-11-12"),
			});
		expect(route("workload-identity").selection.selectedKind).toBe(
			"team-vault",
		);
		expect(() => route("stored-token")).toThrow(/stored team token/u);
	});
});
