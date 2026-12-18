import type { HttpTransport } from "@hobo/core";
import type { ArtifactRef, ReasonRecord } from "../_generated/cd_pb.js";

export type RegistryDigest = Readonly<{
	algorithm: "sha1" | "sha256" | "sha512";
	hex: string;
	source: string;
}>;

export type LookupResult =
	| Readonly<{ ok: true; digests: readonly RegistryDigest[] }>
	| Readonly<{ ok: false; reason: ReasonRecord }>;

export type ArtifactRegistryVerifier = (
	http: HttpTransport,
	artifact: ArtifactRef,
) => Promise<LookupResult>;
