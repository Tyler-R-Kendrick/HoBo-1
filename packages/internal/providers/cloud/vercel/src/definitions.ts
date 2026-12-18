/**
 * The sponsor-backed Vercel products the catalog selects over.
 *
 * These are *data*. The single most important fact they carry is that HoBo is
 * the initial owner and the cost bearer: `bootstrapStrategyRef` is
 * `bootstrap.vercel.sponsored/v1`, `bootstrapClass` on the lease is `sponsor`,
 * and `sponsorExposureMinorUnits` is greater than zero, which is what makes a
 * trust policy with `allowSponsor: false` or a zero sponsor budget reject them.
 *
 * Vercel is never classified as direct anonymous. Vercel Drop still requires a
 * Vercel account, so it is not an anonymous deployment path either; it lives in
 * `temporary-station.ts` and is deliberately not described by these
 * definitions.
 */
import type {
	ProfileImplementation,
	SelectionCandidate,
} from "@hobo/manifest-profiles";

import {
	type ProviderResourceDefinitionData,
	type ProviderSourceRef,
	RESOURCE_DEFINITION_SCHEMA,
	type ResourceDefinitionSemanticsData,
	semanticsToSelectionCandidate,
} from "./resource-definition.js";
import {
	RESOURCE_TRANSFER_CAPABLE_MARKETPLACE_PROVIDERS,
	VERCEL_PROVIDER_ID,
	VERCEL_SPONSORED_PROJECT_TRANSFER_DEFINITION_ID,
} from "./sponsored-transfer.js";

/**
 * Product-level definition ids.
 *
 * They are separate from the *strategy* id
 * ({@link VERCEL_SPONSORED_PROJECT_TRANSFER_DEFINITION_ID}) because one transfer
 * ceremony backs three offers: a sponsored site, a sponsored HTTP API, and a
 * sponsored deployment handed over together with its marketplace database.
 */
export const VERCEL_SPONSORED_WEB_DEFINITION_ID =
	"vercel.sponsored-web/v1" as const;
export const VERCEL_SPONSORED_API_DEFINITION_ID =
	"vercel.sponsored-api/v1" as const;
export const VERCEL_CLAIM_DEPLOYMENT_DEFINITION_ID =
	"vercel.claim-deployment/v1" as const;

/** Bootstrap strategy every sponsored Vercel product is provisioned through. */
export const VERCEL_BOOTSTRAP_STRATEGY_REF =
	"bootstrap.vercel.sponsored/v1" as const;
/** The transfer ceremony that claims them. */
export const VERCEL_CLAIM_STRATEGY_REF =
	VERCEL_SPONSORED_PROJECT_TRANSFER_DEFINITION_ID;

/** Date a human read the official sources listed in the README. */
export const VERCEL_EVIDENCE_CHECKED_AT = "2026-08-08";

const NINETY_DAYS_MS = 90 * 24 * 60 * 60 * 1000;

/**
 * Sponsor exposure per sponsored deployment, in minor currency units.
 *
 * This is a HoBo-side budget marker, not a Vercel price: no vendor price is
 * transcribed here. Its only load-bearing property is being greater than zero,
 * which forces sponsor-aware trust policy to make a decision instead of
 * treating the product as free.
 */
export const VERCEL_SPONSOR_EXPOSURE_MINOR_UNITS = 100;

export const VERCEL_SOURCE_REFS: readonly ProviderSourceRef[] = [
	{
		url: "https://vercel.com/docs/deployments/claim-deployments",
		checkedAt: VERCEL_EVIDENCE_CHECKED_AT,
		note: "Claim URL https://vercel.com/claim-deployment?code=&returnUrl=, the transfer-request/accept endpoints, and the associated-resource providers that support transfer (Neon, Supabase, Prisma)",
	},
	{
		url: "https://vercel.com/docs/rest-api/projects/create-project-transfer-request",
		checkedAt: VERCEL_EVIDENCE_CHECKED_AT,
		note: "POST /projects/{idOrName}/transfer-request returns { code }, valid for 24 hours; documents 401, 403, and 410 responses",
	},
	{
		url: "https://vercel.com/docs/integrations/create-integration/marketplace-flows",
		checkedAt: VERCEL_EVIDENCE_CHECKED_AT,
		note: "Resources with Claim Deployments: verify/accept callbacks are implemented by the integration provider; credential rotation syncs environment variables but does not redeploy",
	},
	{
		url: "https://vercel.com/docs/rest-api/authentication/delete-an-authentication-token",
		checkedAt: VERCEL_EVIDENCE_CHECKED_AT,
		note: "DELETE /v3/user/tokens/{tokenId} invalidates an authentication token for future requests",
	},
	{
		url: "https://vercel.com/docs/rest-api/projects/find-a-project-by-id-or-name",
		checkedAt: VERCEL_EVIDENCE_CHECKED_AT,
		note: "GET /v9/projects/{idOrName} returns the project with a required accountId, which is the ownership fact this driver re-reads",
	},
];

const CONFORMANCE_SUFFIX = `@${VERCEL_EVIDENCE_CHECKED_AT}`;

function implementation(
	profileId: string,
	conformance: ProfileImplementation["conformance"],
): ProfileImplementation {
	return {
		profileId,
		versionRange: ">=1",
		realization: "native",
		conformanceRef: `hobo.conformance/${profileId}#vercel.sponsored${CONFORMANCE_SUFFIX}`,
		conformance,
	};
}

function nativeImplementation(
	profileId: string,
	conformance: ProfileImplementation["conformance"],
): ProfileImplementation {
	return {
		...implementation(profileId, conformance),
		conformanceRef: `hobo.conformance/${profileId}#vercel.native${CONFORMANCE_SUFFIX}`,
	};
}

export type VercelDefinitionOverrides = {
	readonly evidenceExpiresAtMs?: number;
	readonly evidenceSignatureValid?: boolean;
	readonly secretCustodyAvailable?: boolean;
	readonly conformance?: ProfileImplementation["conformance"];
	readonly sponsorExposureMinorUnits?: number;
};

/** Facts every sponsored Vercel product shares. */
function baseSemantics(
	overrides: VercelDefinitionOverrides,
): Omit<
	ResourceDefinitionSemanticsData,
	| "productId"
	| "displayName"
	| "implementsProfiles"
	| "structuredCapabilities"
	| "runtimeModels"
> {
	return {
		schemaVersion: RESOURCE_DEFINITION_SCHEMA,
		placementConstraints: [],
		producesBindingProfiles: ["binding.http/v1"],
		migrationProfiles: [],
		bootstrapStrategyRef: VERCEL_BOOTSTRAP_STRATEGY_REF,
		guestLeaseTemplateRef: "hobo.guest-lease/vercel.sponsored/v1",
		claimStrategyRef: VERCEL_CLAIM_STRATEGY_REF,
		compilerRef: "compile.vercel.sponsored-transfer/v1",
		executorRef: "execute.vercel.sponsored-transfer/v1",
		permissionProfileRef: "permissions.vercel.sponsor-token/v1",
		trustEvidenceRef: `hobo.evidence/provider-vercel/sponsored-project-transfer${CONFORMANCE_SUFFIX}`,
		sourceEvidenceRefs: VERCEL_SOURCE_REFS.map((source) => source.url),
		remediation: [
			{
				code: "claim.transfer-code-expired",
				message:
					"The transfer code passed its documented 24 hour window. Request a new transfer code; the deployment itself is unaffected.",
			},
			{
				code: "claim.resource-not-transferred",
				message:
					"The project moved but an associated marketplace resource did not. Confirm the target team has the provider's integration installed and can accept its billing plan, then repair the resource item.",
			},
			{
				code: "claim.sponsor-authority-remains",
				message:
					"The sponsoring credential can still reach the project. Revoke the deployment tokens issued before the claim before reporting the claim complete.",
			},
		],
		// Vercel is a long-established provider; this is a maturity class, not
		// an endorsement or a partnership claim.
		providerClass: "established",
		evidenceExpiresAtMs:
			overrides.evidenceExpiresAtMs ??
			Date.parse(VERCEL_EVIDENCE_CHECKED_AT) + NINETY_DAYS_MS,
		evidenceSignatureValid: overrides.evidenceSignatureValid ?? true,
		// The sponsoring token keeps working after the transfer until it is
		// revoked, so authority is removable rather than absent by default.
		creatorAuthorityAfterClaim: "rotatable",
		claimAtomicity: "provider-bundled",
		claimActionCount: 1,
		continuity: {
			endpoint: "preserved",
			data: "preserved",
			credentials: "revoked",
		},
		// No export driver is implemented for a Vercel project, and an
		// unimplemented export path is worse than an absent one.
		supportsExport: false,
		supportsRotation: true,
		supportsRevocation: true,
		sponsorExposureMinorUnits:
			overrides.sponsorExposureMinorUnits ??
			VERCEL_SPONSOR_EXPOSURE_MINOR_UNITS,
		secretCustodyAvailable: overrides.secretCustodyAvailable ?? true,
	};
}

/** Facts common to every sponsored product, exposed for ranking. */
function sponsoredCapabilities() {
	return {
		bootstrap: "sponsor-backed",
		// HoBo owns the Vercel account and bears the cost until a human claims.
		sponsorOwnsProviderAccount: true,
		anonymousDeployment: false,
		claimBoundary: "project",
		claimCeremony: "provider-bundled",
		claimDeadlineHours: 24,
		// The transfer-request response has no expiry field, so the deadline is
		// derived from the documented window and labelled as such.
		expirySource: "documented-window",
		transferableResourceProducts:
			RESOURCE_TRANSFER_CAPABLE_MARKETPLACE_PROVIDERS,
		httpsOnly: true,
	};
}

export function createVercelSponsoredWebDefinition(
	overrides: VercelDefinitionOverrides = {},
): ProviderResourceDefinitionData {
	const conformance = overrides.conformance ?? "pass";
	return {
		id: VERCEL_SPONSORED_WEB_DEFINITION_ID,
		providerId: VERCEL_PROVIDER_ID,
		port: "compute",
		semantics: {
			...baseSemantics(overrides),
			productId: "vercel.sponsored-web",
			displayName: "Vercel sponsored web deployment (claimable)",
			implementsProfiles: [
				implementation("web.static/v1", conformance),
				implementation("web.hosted/v1", conformance),
				implementation("web.ssr/v1", conformance),
			],
			runtimeModels: ["serverless_faas", "paas"],
			structuredCapabilities: {
				...sponsoredCapabilities(),
				customDomain: true,
				streamingResponse: true,
			},
		},
	};
}

export function createVercelSponsoredApiDefinition(
	overrides: VercelDefinitionOverrides = {},
): ProviderResourceDefinitionData {
	const conformance = overrides.conformance ?? "pass";
	return {
		id: VERCEL_SPONSORED_API_DEFINITION_ID,
		providerId: VERCEL_PROVIDER_ID,
		port: "compute",
		semantics: {
			...baseSemantics(overrides),
			productId: "vercel.sponsored-api",
			displayName: "Vercel sponsored HTTP API (claimable)",
			implementsProfiles: [implementation("api.http/v1", conformance)],
			runtimeModels: ["serverless_faas"],
			structuredCapabilities: {
				...sponsoredCapabilities(),
				streaming: true,
				egress: true,
			},
		},
	};
}

/**
 * The claim-deployment product: a sponsored deployment handed over *with* its
 * associated marketplace resources.
 *
 * It costs two human actions rather than one — the dashboard ceremony, then
 * the owner rotating the database credential the sponsor still holds — and its
 * credential continuity is `rotated`, not `revoked`.
 */
export function createVercelClaimDeploymentDefinition(
	overrides: VercelDefinitionOverrides = {},
): ProviderResourceDefinitionData {
	const conformance = overrides.conformance ?? "pass";
	return {
		id: VERCEL_CLAIM_DEPLOYMENT_DEFINITION_ID,
		providerId: VERCEL_PROVIDER_ID,
		port: "compute",
		semantics: {
			...baseSemantics(overrides),
			productId: "vercel.claim-deployment",
			displayName: "Vercel claimable deployment with associated resources",
			implementsProfiles: [
				implementation("web.static/v1", conformance),
				implementation("web.hosted/v1", conformance),
			],
			runtimeModels: ["serverless_faas", "paas"],
			structuredCapabilities: {
				...sponsoredCapabilities(),
				associatedResourceTransfer: true,
				customDomain: true,
			},
			// The associated database remains in its own provider Yard; a Vercel
			// project is not a Postgres product or a Postgres binding producer.
			producesBindingProfiles: ["binding.http/v1"],
			claimAtomicity: "best-effort-saga",
			claimActionCount: 2,
			continuity: {
				endpoint: "preserved",
				data: "preserved",
				credentials: "rotated",
			},
		},
	};
}

export const VERCEL_SPONSORED_DEFINITIONS: readonly ProviderResourceDefinitionData[] =
	[
		createVercelSponsoredWebDefinition(),
		createVercelSponsoredApiDefinition(),
		createVercelClaimDeploymentDefinition(),
	];

export const VERCEL_SPONSORED_CANDIDATES: readonly SelectionCandidate[] =
	VERCEL_SPONSORED_DEFINITIONS.map(semanticsToSelectionCandidate);

/** Native immutable static deployment using an operator-owned project. */
export function createVercelStaticDeployDefinition(
	overrides: VercelDefinitionOverrides = {},
): ProviderResourceDefinitionData {
	const conformance = overrides.conformance ?? "pass";
	return {
		id: "vercel.static-deploy/v1",
		providerId: VERCEL_PROVIDER_ID,
		port: "compute",
		semantics: {
			schemaVersion: RESOURCE_DEFINITION_SCHEMA,
			productId: "vercel.static-deploy/v1",
			displayName: "Vercel immutable static deployment in an owned project",
			implementsProfiles: [
				implementation("web.static/v1", conformance),
				implementation("web.hosted/v1", conformance),
			],
			runtimeModels: ["paas"],
			structuredCapabilities: {
				bootstrap: "operator-credential",
				anonymousDeployment: false,
				httpsOnly: true,
				immutableArtifact: true,
				serverlessFunctions: false,
				serverSideRendering: false,
			},
			placementConstraints: [],
			producesBindingProfiles: ["binding.http/v1"],
			migrationProfiles: [],
			bootstrapStrategyRef: "bootstrap.vercel.operator-credential/v1",
			claimStrategyRef: "claim.none/v1",
			compilerRef: "compile.vercel.static-deploy/v1",
			executorRef: "execute.vercel.static-deploy/v1",
			permissionProfileRef: "permissions.vercel.operator-token/v1",
			trustEvidenceRef: `hobo.evidence/provider-vercel/static-deploy${CONFORMANCE_SUFFIX}`,
			sourceEvidenceRefs: [
				"https://vercel.com/docs/rest-api/reference/endpoints/deployments/create-a-new-deployment",
			],
			remediation: [],
			providerClass: "established",
			evidenceExpiresAtMs:
				overrides.evidenceExpiresAtMs ??
				Date.parse(VERCEL_EVIDENCE_CHECKED_AT) + NINETY_DAYS_MS,
			evidenceSignatureValid: overrides.evidenceSignatureValid ?? true,
			creatorAuthorityAfterClaim: "absent",
			claimAtomicity: "single-resource",
			claimActionCount: 0,
			continuity: {
				endpoint: "preserved",
				data: "not-applicable",
				credentials: "not-applicable",
			},
			supportsExport: false,
			supportsRotation: false,
			supportsRevocation: true,
			sponsorExposureMinorUnits: 0,
			secretCustodyAvailable: overrides.secretCustodyAvailable ?? true,
		},
	};
}

export function createVercelGitFunctionDefinition(
	overrides: VercelDefinitionOverrides = {},
): ProviderResourceDefinitionData {
	const base = createVercelStaticDeployDefinition(overrides);
	return {
		...base,
		id: "vercel.function/v1",
		semantics: {
			...base.semantics,
			productId: "vercel.function/v1",
			displayName: "Vercel staged Git function deployment",
			implementsProfiles: [
				nativeImplementation("api.http/v1", overrides.conformance ?? "unknown"),
				nativeImplementation(
					"service.queue-consumer/v1",
					overrides.conformance ?? "unknown",
				),
			],
			structuredCapabilities: {
				bootstrap: "operator-credential",
				httpsOnly: true,
				immutableArtifact: true,
				serverlessFunctions: true,
			},
			compilerRef: "compile.vercel.function/v1",
			executorRef: "execute.vercel.function/v1",
			trustEvidenceRef: "hobo.evidence/provider-vercel/git-function",
			sourceEvidenceRefs: [
				"https://vercel.com/docs/rest-api/deployments/create-a-new-deployment",
				"https://vercel.com/docs/cli/deploy",
			],
			evidenceSignatureValid: overrides.evidenceSignatureValid ?? false,
			secretCustodyAvailable: overrides.secretCustodyAvailable ?? false,
		},
	};
}

/** Operator-owned project. Account ownership, Git linkage, permission, custody
 * and project-level costs require independently verified evidence. */
export function createVercelProjectDefinition(
	overrides: VercelDefinitionOverrides = {},
): ProviderResourceDefinitionData {
	const base = createVercelStaticDeployDefinition(overrides);
	return {
		...base,
		id: "vercel.project/v1",
		port: "project",
		semantics: {
			...base.semantics,
			productId: "vercel.project/v1",
			displayName: "Vercel project",
			implementsProfiles: [
				nativeImplementation(
					"web.project/v1",
					overrides.conformance ?? "unknown",
				),
			],
			structuredCapabilities: {
				bootstrap: "operator-credential",
				providerOwned: true,
			},
			producesBindingProfiles: [],
			compilerRef: "compile.vercel.project/v1",
			executorRef: "execute.vercel.project/v1",
			trustEvidenceRef: "hobo.evidence/provider-vercel/project",
			sourceEvidenceRefs: [
				"https://vercel.com/docs/rest-api/projects/create-a-project",
				"https://vercel.com/docs/rest-api/projects/find-a-project-by-id-or-name",
			],
			evidenceSignatureValid: overrides.evidenceSignatureValid ?? false,
			secretCustodyAvailable: overrides.secretCustodyAvailable ?? false,
			continuity: {
				endpoint: "not-applicable",
				data: "not-applicable",
				credentials: "not-applicable",
			},
		},
	};
}

/** Native Blob store. Actual account access, capacity, custody and pricing
 * require independently verified evidence before selection or mutation. */
export function createVercelBlobDefinition(
	overrides: VercelDefinitionOverrides = {},
): ProviderResourceDefinitionData {
	const base = createVercelStaticDeployDefinition(overrides);
	return {
		...base,
		id: "vercel.blob/v1",
		port: "objectStore",
		semantics: {
			...base.semantics,
			productId: "vercel.blob/v1",
			displayName: "Vercel Blob object store",
			implementsProfiles: [
				nativeImplementation(
					"bucket.object/v1",
					overrides.conformance ?? "unknown",
				),
			],
			structuredCapabilities: {
				bootstrap: "operator-credential",
				httpsOnly: true,
				providerOwned: true,
			},
			producesBindingProfiles: [],
			compilerRef: "compile.vercel.blob/v1",
			executorRef: "execute.vercel.blob/v1",
			trustEvidenceRef: "hobo.evidence/provider-vercel/blob",
			evidenceSignatureValid: overrides.evidenceSignatureValid ?? false,
			secretCustodyAvailable: overrides.secretCustodyAvailable ?? false,
			sourceEvidenceRefs: [
				"https://vercel.com/docs/vercel-blob",
				"https://vercel.com/docs/vercel-blob/usage-and-pricing",
			],
			continuity: {
				endpoint: "not-applicable",
				data: "preserved",
				credentials: "not-applicable",
			},
		},
	};
}

export function createVercelDeploymentComponentDefinition(
	productId: "vercel.queues/v1" | "vercel.schedules/v1" | "vercel.cron/v1",
	overrides: VercelDefinitionOverrides = {},
): ProviderResourceDefinitionData {
	const base = createVercelGitFunctionDefinition(overrides);
	const queue = productId === "vercel.queues/v1";
	const cron = productId === "vercel.cron/v1";
	const profiles = queue
		? ["queue.at-least-once/v1", "queue.delay/v1"]
		: ["service.scheduled/v1"];
	return {
		...base,
		id: productId,
		port: queue ? "queue" : "schedule",
		semantics: {
			...base.semantics,
			productId,
			displayName: queue
				? "Vercel deployment queue"
				: cron
					? "Vercel production deployment cron"
					: "Vercel deployment schedule",
			implementsProfiles: profiles.map((profile) =>
				nativeImplementation(profile, overrides.conformance ?? "unknown"),
			),
			structuredCapabilities: queue
				? {
						deploymentOwned: true,
						atLeastOnce: true,
						maxRetentionSeconds: 604800,
						maxDelaySeconds: 604800,
						beta: true,
					}
				: {
						deploymentOwned: true,
						...(cron
							? { productionOnly: true }
							: { previewRequiresActivation: true }),
					},
			producesBindingProfiles: [],
			compilerRef: `compile.${productId}`,
			executorRef: `execute.${productId}`,
			trustEvidenceRef: `hobo.evidence/provider-vercel/${productId}`,
			sourceEvidenceRefs: queue
				? [
						"https://vercel.com/docs/queues",
						"https://vercel.com/docs/queues/api",
					]
				: cron
					? [
							"https://vercel.com/docs/schedules/cron-jobs/manage-cron-jobs",
							"https://vercel.com/docs/cron-jobs/usage-and-pricing",
						]
					: [
							"https://vercel.com/docs/schedules/configuration",
							"https://vercel.com/docs/schedules/limits",
						],
			continuity: {
				endpoint: "not-applicable",
				data: queue ? "discarded" : "not-applicable",
				credentials: "not-applicable",
			},
		},
	};
}

export function createVercelSandboxHostDefinition(
	overrides: VercelDefinitionOverrides = {},
): ProviderResourceDefinitionData {
	const base = createVercelGitFunctionDefinition(overrides);
	return {
		...base,
		id: "vercel.sandbox-host/v1",
		port: "compute",
		semantics: {
			...base.semantics,
			productId: "vercel.sandbox-host/v1",
			displayName: "Vercel isolated Sandbox execution host",
			implementsProfiles: [
				nativeImplementation(
					"service.batch/v1",
					overrides.conformance ?? "unknown",
				),
			],
			structuredCapabilities: {
				attachOnly: true,
				isolated: true,
				ephemeral: true,
			},
			producesBindingProfiles: [],
			compilerRef: "compile.vercel.sandbox-host/v1",
			executorRef: "execute.vercel.sandbox-host/v1",
			trustEvidenceRef: "hobo.evidence/provider-vercel/sandbox-host",
			sourceEvidenceRefs: [
				"https://vercel.com/docs/vercel-sandbox",
				"https://vercel.com/docs/vercel-sandbox/usage-and-pricing",
			],
			continuity: {
				endpoint: "not-applicable",
				data: "not-applicable",
				credentials: "not-applicable",
			},
		},
	};
}
export const VERCEL_DEFINITIONS: readonly ProviderResourceDefinitionData[] = [
	...VERCEL_SPONSORED_DEFINITIONS,
	createVercelStaticDeployDefinition(),
	createVercelGitFunctionDefinition(),
	createVercelProjectDefinition(),
	createVercelBlobDefinition(),
	createVercelDeploymentComponentDefinition("vercel.queues/v1"),
	createVercelDeploymentComponentDefinition("vercel.schedules/v1"),
	createVercelDeploymentComponentDefinition("vercel.cron/v1"),
	createVercelSandboxHostDefinition(),
];
