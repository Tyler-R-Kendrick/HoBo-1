import { parseCdComposeConfig } from "@hobo/cd-core/compose";
import { expect, it } from "vitest";
import { readS3ArtifactSelection, S3_ARTIFACT_ENV } from "../src/index.js";

const home = "/home/u/.hobo";
it("parses s3-compatible artifacts and refuses an incomplete or plaintext one", () => {
	const ok = parseCdComposeConfig({
		readArtifactBackend: readS3ArtifactSelection,
		env: {
			[S3_ARTIFACT_ENV.s3Endpoint]: "https://s3.example",
			[S3_ARTIFACT_ENV.s3Bucket]: "b",
			[S3_ARTIFACT_ENV.s3Region]: "r",
			[S3_ARTIFACT_ENV.s3CredentialRef]: "secret://cd/s3",
		},
		home,
		simulate: false,
	});
	expect(ok.ok && ok.value.artifacts.backend).toBe("s3-compatible");
	const bad = parseCdComposeConfig({
		readArtifactBackend: readS3ArtifactSelection,
		env: { [S3_ARTIFACT_ENV.s3Endpoint]: "http://s3.example" },
		home,
		simulate: false,
	});
	expect(bad.ok).toBe(false);
	if (!bad.ok) expect(bad.reasons[0]?.code).toBe("compose-artifacts-invalid");
});
