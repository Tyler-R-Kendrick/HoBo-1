# Package registry verification

Import `artifactRegistryVerifiers` from `@hobo/cd-package-registries/artifacts` and supply it to CD as `artifactRegistries`. The CLI includes these adapters. Extend the registry map with your own ecosystem and digest lookup.

| Ecosystem | Registry digest at the coordinate |
|---|---|
| `store` (or none) | the store's verified copy (and size, when declared) |
| `oci` | manifest fetched by digest (`host/repo[:tag]@sha256:…`), hashed, and `Docker-Content-Digest` cross-checked; anonymous bearer-token flow |
| `npm` | `dist.integrity` (sha256 directly, sha512 via the stored copy), `dist.shasum` fallback |
| `nuget` | registration leaf → catalog `packageHash` (SHA512 via the stored copy); the catalog must be on the registration host |
| `pypi` | `urls[].digests.sha256` of the named file (`file_name` qualifier or artifact name) |
| `maven` | `.sha256`, else `.sha1` via the stored copy |
| `cargo` | sparse index `cksum` for the pinned version |
| `rubygems` | `sha` of the pinned version (`platform` qualifier honoured) |
| `git`, `http` | only through a stored copy, else `artifact-unverifiable` |

Coordinates must pin a version (or an OCI digest): a tag or a version-less
  purl is `artifact-coordinate-mutable`. A `repository_url` qualifier must be
  https without credentials. An unknown ecosystem is
  `artifact-ecosystem-unsupported` and is never consulted.
