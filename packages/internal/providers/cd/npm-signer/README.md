# npm provenance signer

Sign the tarball produced by a GitHub Actions release job. The resulting Sigstore bundle binds the package name and version to its SHA-512 digest for npm and its SHA-256 digest for HoBo Freight.

```ts
import { readFile } from "node:fs/promises";
import {
  githubActionsBuild,
  signNpmProvenance,
  sigstoreKeylessSigner,
} from "@hobo/cd-npm-signer";

const tarball = await readFile("demo-1.0.0.tgz");
const proof = await signNpmProvenance(
  { name: "@example/demo", version: "1.0.0", tarball },
  githubActionsBuild(process.env),
  sigstoreKeylessSigner(),
);
```

Give the release job `id-token: write` to obtain its signing identity. Attach `proof.bundle` to the npm publish and record `proof.subjectDigest` with the release. The workspace imports this package as `@hobo/cd-npm-signer`.

The signer writes an in-toto Statement v1 with the SLSA provenance v1 predicate. Before returning a bundle, it checks that its DSSE payload matches the exact statement it constructed. The CD verifier's contract test signs under a per-run trust root, verifies the bundle and checks npm's matching rules for the package URL and SHA-512 digest. [Signing and verification tests](../../../cd/core/test/provenance/signer.test.ts)
