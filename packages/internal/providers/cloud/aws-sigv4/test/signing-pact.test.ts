import { create, fromBinary, toBinary, toJson } from "@bufbuild/protobuf";
import { expect, it } from "vitest";
import contract from "../contracts/aws-sigv4.pact.json" with { type: "json" };
import { SigV4SigningProofSchema } from "../src/_generated/signing_proof_pb.js";
import { signAwsRequest } from "../src/index.js";

for (const interaction of contract.interactions) {
	it(interaction.description, () => {
		const { method, path, headers } = interaction.request;
		const signed = signAwsRequest({
			method,
			url: new URL(path, `https://${headers.Host}`).href,
			region: "us-east-1",
			service: "service",
			now: new Date("2015-08-30T12:36:00Z"),
			credentials: {
				accessKeyId: "AKIDEXAMPLE",
				secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
			},
			contentSha256Header: false,
		});
		expect(signed.headers["x-amz-date"]).toBe(headers["X-Amz-Date"]);
		const proof = create(SigV4SigningProofSchema, signed);
		expect(
			toJson(
				SigV4SigningProofSchema,
				fromBinary(
					SigV4SigningProofSchema,
					toBinary(SigV4SigningProofSchema, proof),
				),
			),
		).toEqual(interaction.response.body);
	});
}
