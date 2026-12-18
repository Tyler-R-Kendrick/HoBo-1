import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { StaticCredentials } from "@hobo/cd-core/testing/artifacts";
import { expect, it } from "vitest";
import { S3StoreLocationSchema } from "../src/_generated/store_location_pb.js";
import { parseS3Config } from "../src/backend.js";

it("round-trips the configured location separately from runtime credentials and transport", () => {
	const location = create(S3StoreLocationSchema, {
		endpoint: "https://objects.example",
		bucket: "artifacts",
		region: "us-east-1",
		credentialRef: "artifact-writer",
	});
	const decoded = fromBinary(
		S3StoreLocationSchema,
		toBinary(S3StoreLocationSchema, location),
	);
	const config = parseS3Config({
		...decoded,
		backend: "s3-compatible",
		credentials: new StaticCredentials({}),
		http: async () => {
			throw new Error("Unexpected network access");
		},
	});
	expect(config.credentialRef).toBe(location.credentialRef);
	expect(() =>
		parseS3Config({
			...config,
			endpoint: "https://user:password@objects.example",
		}),
	).toThrow(/embed credentials/);
});
