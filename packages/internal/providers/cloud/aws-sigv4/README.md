# @hobo/aws-sigv4

Import `signAwsRequest` to sign a request to an AWS Signature Version 4 compatible service. Supply the credentials, signing region, service, HTTP method, URL and payload for that request. The signer returns signed headers and leaves sending the request to the caller.

The published SigV4 test vectors run with `pnpm --filter @hobo/aws-sigv4 test`.
