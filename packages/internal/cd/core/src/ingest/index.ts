// "@hobo/cd/ingest" (WP1): push ingress into the Freight ledger: manifests,
// in-toto/SLSA attestations, inbound CDEvents, and OIDC trusted publishers.

export { writeFreightManifest } from "../freight/manifest.js";
export {
	type ArtifactCdEvent,
	CDEVENT_ATTESTATION_KEY,
	CDEVENT_MAX_BYTES,
	parseArtifactCdEvent,
} from "./cdevent.js";
export {
	createFreightIngest,
	DECLARATION_HASH_PARAMETER,
	type FreightIngestDeps,
} from "./ingest.js";
export {
	cacheLifetimeMs,
	createTrustedPublisherVerifier,
	JWKS_FORCED_REFRESH_INTERVAL_MS,
	parseTrustedPublisher,
	readTrustedPublishers,
	type TrustedPublisherVerifierDeps,
} from "./publishers.js";
export {
	artifactFromSubject,
	type Purl,
	parsePurl,
	sourcesForPurl,
} from "./purl.js";
export {
	INGEST_METRIC,
	INGEST_REASON,
	type IngestReasonCode,
} from "./reasons.js";
export {
	APPLICATION_DECLARATION_HASH,
	type ApplicationReleaseDeps,
	type ApplicationReleaseInput,
	canonicalFileIndex,
	fileIndexDigest,
	type NormalizedApplicationRelease,
	normalizeApplicationRelease,
	verifyApplicationContent,
} from "./release-normalization.js";
