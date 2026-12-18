import {
	type ArtifactStoreDeps,
	createArtifactStore,
} from "@hobo/cd-core/artifacts";
import {
	type ArtifactSelectionReader,
	composeRefusal,
} from "@hobo/cd-core/compose";
import { createS3Backend, type S3Config } from "./backend.js";

export * from "./backend.js";
export * from "./source.js";

export const S3_ARTIFACT_ENV = Object.freeze({
	s3Endpoint: "HOBO_CD_S3_ENDPOINT",
	s3Bucket: "HOBO_CD_S3_BUCKET",
	s3Region: "HOBO_CD_S3_REGION",
	s3CredentialRef: "HOBO_CD_S3_CREDENTIAL_REF",
});

export function createS3ArtifactStore(
	config: S3Config,
	deps: ArtifactStoreDeps,
) {
	return createArtifactStore(
		{ backend: "provider", driver: createS3Backend(config, deps.now) },
		deps,
	);
}

export const readS3ArtifactSelection: ArtifactSelectionReader = (env) => {
	const endpoint = env[S3_ARTIFACT_ENV.s3Endpoint]?.trim();
	if (!endpoint) return { ok: true, value: undefined };
	const bucket = env[S3_ARTIFACT_ENV.s3Bucket]?.trim();
	const region = env[S3_ARTIFACT_ENV.s3Region]?.trim();
	const credentialRef = env[S3_ARTIFACT_ENV.s3CredentialRef]?.trim();
	if (
		!endpoint.startsWith("https://") ||
		!bucket ||
		!region ||
		!credentialRef
	) {
		return composeRefusal(
			"compose-artifacts-invalid",
			`s3-compatible artifacts need an https ${S3_ARTIFACT_ENV.s3Endpoint}, ${S3_ARTIFACT_ENV.s3Bucket}, ${S3_ARTIFACT_ENV.s3Region} and ${S3_ARTIFACT_ENV.s3CredentialRef}`,
			S3_ARTIFACT_ENV.s3Endpoint,
		);
	}
	return {
		ok: true,
		value: {
			backend: "s3-compatible",
			open: ({ credentials, http, now }) =>
				createS3Backend(
					{
						backend: "s3-compatible",
						endpoint,
						bucket,
						region,
						credentialRef,
						credentials,
						http,
					},
					now,
				),
		},
	};
};
