import { fromJson, type JsonObject, toJson } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";
import {
	ArtifactRefSchema,
	ProvenanceRefSchema,
} from "../src/_generated/cd_pb.js";
import { isJsonObject, jsonOf } from "../src/artifacts/json.js";
import { createProvenanceVerifier } from "../src/provenance/index.js";
import { context, MemoryEventStore, TENANT } from "../test/artifacts/fakes.js";

import provenancePact from "./artifacts.provenance.pact.json" with {
	type: "json",
};

/** A Pact body or document as a JSON object (throws when it is not one). */
function objectOf<T>(value: T): JsonObject {
	const json = jsonOf(value);
	if (!isJsonObject(json)) throw new Error("expected a JSON object");
	return json;
}

describe("attestation → provenance verifier (artifacts.provenance.pact.json)", () => {
	it("is a v4 message Pact", () => {
		expect(provenancePact.metadata.pactSpecification.version).toBe("4.0.0");
		expect(
			provenancePact.interactions.every(
				(item) => item.type === "Synchronous/Messages",
			),
		).toBe(true);
	});

	for (const interaction of provenancePact.interactions) {
		it(interaction.description, async () => {
			const request = interaction.request.contents;
			const at = Date.parse(request.at);
			const verifier = createProvenanceVerifier({
				store: new MemoryEventStore(),
				tenant: TENANT,
				now: () => at,
				http: async () => ({ status: 599, headers: {}, body: "" }),
				trustPolicy: objectOf(request.trustPolicy),
			});
			const outcome = await verifier.verify(
				{
					statement: Buffer.from(request.statementBase64, "base64"),
					bundle: new TextEncoder().encode(JSON.stringify(request.bundle)),
					subjects: request.subjects.map((subject) =>
						fromJson(ArtifactRefSchema, objectOf(subject)),
					),
					trustedBuilderIds: request.trustedBuilderIds,
					trustedSignerIdentities: request.trustedSignerIdentities,
				},
				context(() => at),
			);
			const expected = interaction.response[0]?.contents;
			expect(
				outcome.ok
					? {
							ok: true,
							provenance: outcome.value.map((item) =>
								toJson(ProvenanceRefSchema, item),
							),
						}
					: { ok: false, codes: outcome.reasons.map((reason) => reason.code) },
			).toEqual(expected);
		});
	}
});
