import assert from "node:assert/strict";
import type { JsonObject } from "@hobo/core/json";
import { describe, it } from "vitest";
import {
	assertGuestEvidenceMatchesOffer,
	type GuestResolutionEvidence,
	type GuestResolutionInput,
	parseGuestResolutionEvidence,
	parseGuestResolutionInput,
} from "../src/guest-evidence.js";
import { canonicalResolutionJson } from "../src/signing.js";
import type { ResolutionReceipt } from "../src/types.js";

const D_A = `sha256:${"a".repeat(64)}`;
const D_B = `sha256:${"b".repeat(64)}`;
const D_C = `sha256:${"c".repeat(64)}`;
const D_D = `sha256:${"d".repeat(64)}`;

const input = (over: Partial<GuestResolutionInput> = {}): JsonObject => ({
	recipeId: "claimable-webhook-inbox",
	topologyDigest: D_A,
	offerDigest: D_B,
	consentDigest: D_C,
	bootstrapClass: "public-anonymous",
	sponsorCostCapMinorUnits: 0,
	maxClaimActions: 2,
	...over,
});
const placement = (over: JsonObject = {}): JsonObject => ({
	resourceId: "api",
	definitionId: "cloudflare.claimable-worker/v1",
	realization: "native",
	runtimeModel: "serverless_faas",
	capabilityProfileRefs: ["api.http/v1"],
	bootstrapClass: "public-anonymous",
	claimMode: "account-claim",
	creatorAuthorityAfterClaim: "reauthorization-required",
	...over,
});
const evidence = (over: JsonObject = {}): JsonObject => ({
	recipeId: "claimable-webhook-inbox",
	topologyDigest: D_A,
	offerDigest: D_B,
	consentDigest: D_C,
	guestLeaseId: "lease-1",
	leaseExpiresAt: "2026-08-09T12:00:00Z",
	claimBundleId: "bundle-1",
	claimAtomicity: "single-resource",
	claimActionCount: 1,
	earliestClaimDeadline: "2026-08-08T23:55:00Z",
	placements: [placement()],
	trustEvidenceRefs: ["trust:cloudflare/temporary-account@2026-08-01"],
	conformanceRefs: ["conformance:api.http/v1@2026-08-01"],
	sponsorCostCapMinorUnits: 0,
	cleanupPolicy: "delete",
	...over,
});

describe("guest resolution validation and signing", () => {
	it("validates guest input, evidence, offer matching, and canonical payload", () => {
		const accepted = parseGuestResolutionInput(input());
		assert.equal(accepted.bootstrapClass, "public-anonymous");
		assert.throws(
			() => parseGuestResolutionInput(input({ sponsorCostCapMinorUnits: 500 })),
			/must be zero/u,
		);
		assert.throws(
			() =>
				parseGuestResolutionInput(
					input({
						bootstrapClass: "sponsor-backed",
						sponsorCostCapMinorUnits: 0,
					}),
				),
			/sponsor-backed/u,
		);
		assert.throws(
			() => parseGuestResolutionInput(input({ topologyDigest: "abc" })),
			/topologyDigest/u,
		);
		assert.throws(
			() =>
				parseGuestResolutionEvidence(
					evidence({ earliestClaimDeadline: undefined }),
				),
			/earliestClaimDeadline/u,
		);
		assert.throws(
			() =>
				parseGuestResolutionEvidence(
					evidence({ placements: [placement({ realization: "bridge" })] }),
				),
			/connectivityRef/u,
		);
		assert.throws(
			() => parseGuestResolutionEvidence(evidence({ trustEvidenceRefs: [] })),
			/trustEvidenceRefs/u,
		);

		const native = parseGuestResolutionEvidence(evidence());
		assertGuestEvidenceMatchesOffer(native, accepted);
		assert.throws(
			() =>
				assertGuestEvidenceMatchesOffer(
					parseGuestResolutionEvidence(evidence({ topologyDigest: D_D })),
					accepted,
				),
			/guest-offer-mismatch/u,
		);
		assert.throws(
			() =>
				assertGuestEvidenceMatchesOffer(
					parseGuestResolutionEvidence(
						evidence({
							claimAtomicity: "best-effort-saga",
							claimActionCount: 2,
						}),
					),
					parseGuestResolutionInput(input({ maxClaimActions: 1 })),
				),
			/claim actions/u,
		);

		const guest = native as GuestResolutionEvidence;
		const receipt: ResolutionReceipt = {
			schemaVersion: "hobo.broker/v1",
			requestId: "req-1",
			brokerId: "broker-1",
			catalogHash: D_A,
			policyHash: D_B as ResolutionReceipt["policyHash"],
			placementPolicyId: "default",
			placements: [
				{
					resourceId: "api",
					providerId: "cloudflare",
					definitionId: "cloudflare.claimable-worker/v1",
					region: "global",
					sku: "worker",
					unit: "request",
					marginalPrice: "0",
				},
			],
			stationId: "station-1",
			railHash: D_C,
			guest,
		};
		const canonical = canonicalResolutionJson(receipt);
		assert.ok(
			canonical.includes("bundle-1") &&
				canonical.includes("reauthorization-required"),
		);
		assert.notEqual(
			canonical,
			canonicalResolutionJson({
				...receipt,
				guest: { ...guest, claimActionCount: 0 },
			}),
		);
	});
});
