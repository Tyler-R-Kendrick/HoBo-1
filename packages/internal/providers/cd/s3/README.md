# S3-compatible CD artifact storage

Import `readS3ArtifactSelection` from `@hobo/cd-s3` into a CD host and pass it to `parseCdComposeConfig` as `readArtifactBackend`. The shipped CLI imports it. Set `HOBO_CD_S3_ENDPOINT`, `HOBO_CD_S3_BUCKET`, `HOBO_CD_S3_REGION` and `HOBO_CD_S3_CREDENTIAL_REF` to select shared storage. The endpoint must use HTTPS. The credential resolver supplies the key pair for each request.

To supply dependencies directly, call `createS3ArtifactStore(config, deps)`. It creates the standard CD content-addressed store backed by `createS3Backend`. The adapter supports path-style addressing and Signature Version 4 at any compatible endpoint.

A conditional create protects each digest from concurrent writers. Uploads over 64 MiB use multipart with a conditional completion and abort on failure. The text transport stores base64 and supports objects up to 256 MiB. CD verifies the SHA-256 digest of the original bytes on read. The storage coordinate and blob key formats are unchanged.

## Operations

| Symptom | Code | Action |
|---|---|---|
| S3 refuses requests | `artifact-backend-rejected` | The credential behind `credentialRef` lacks `s3:GetObject/PutObject/DeleteObject/ListBucket` or multipart permissions, or it expired. Rotate or widen it in the credential resolver; nothing secret is logged. |
| S3 outcome unknown (timeouts, resets) | `artifact-backend-unavailable` "outcome is unknown" | Retry: conditional create makes a repeated put safe. Abandoned multipart uploads are aborted by the store; add a bucket lifecycle rule (`AbortIncompleteMultipartUpload` after 1 day) as a backstop. |
| `artifact-credential-unavailable` | — | The resolver returned no `accessKeyId`/`secretAccessKey` for `credentialRef`. Fix the secret mapping. |
| `artifact-too-large` on S3 | — | Blobs over 256 MiB cannot cross the text `HttpTransport`. Use the filesystem backend for such artifacts or reference them in their registry. |
