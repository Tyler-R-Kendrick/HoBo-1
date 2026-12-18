import type {
	BindleRuntime,
	ClaimAtomicity,
	ContinuityGrade,
	CreatorAuthorityAfterClaim,
	ProfileImplementation,
	ProviderClass,
	SelectionCandidate,
} from "@hobo/manifest-profiles";
import type { ResourceDefinition } from "./catalog.js";

export const RESOURCE_DEFINITION_SCHEMA = "hobo.resource-definition" as const;

export type PlacementConstraint = {
	readonly key: string;
	readonly operator: "in" | "not-in" | "equals" | "exists";
	readonly values: readonly string[];
};

export type RemediationHint = {
	readonly code: string;
	readonly message: string;
};

export type ResourceDefinitionSemantics = {
	readonly schemaVersion: typeof RESOURCE_DEFINITION_SCHEMA;
	readonly productId: string;
	readonly displayName: string;
	readonly implementsProfiles: readonly ProfileImplementation[];
	readonly runtimeModels: readonly BindleRuntime[];
	readonly structuredCapabilities: Readonly<
		Record<string, boolean | number | string | readonly string[]>
	>;
	readonly placementConstraints: readonly PlacementConstraint[];
	readonly producesBindingProfiles: readonly string[];
	readonly requiresConnectivityProfiles?: readonly string[];
	readonly migrationProfiles: readonly string[];
	readonly bootstrapStrategyRef: string;
	readonly guestLeaseTemplateRef?: string;
	readonly claimStrategyRef: string;
	readonly compilerRef: string;
	readonly executorRef: string;
	readonly permissionProfileRef: string;
	readonly trustEvidenceRef: string;
	readonly sourceEvidenceRefs: readonly string[];
	readonly remediation: readonly RemediationHint[];
	readonly providerClass: ProviderClass;
	readonly evidenceExpiresAtMs?: number;
	readonly evidenceSignatureValid: boolean;
	readonly creatorAuthorityAfterClaim: CreatorAuthorityAfterClaim;
	readonly claimAtomicity: ClaimAtomicity;
	readonly claimActionCount: number;
	readonly continuity: {
		readonly endpoint: ContinuityGrade;
		readonly data: ContinuityGrade;
		readonly credentials:
			| "revoked"
			| "rotated"
			| "reauthorized"
			| "retained"
			| "unknown"
			| "not-applicable";
	};
	readonly supportsExport: boolean;
	readonly supportsRotation: boolean;
	readonly supportsRevocation: boolean;
	readonly sponsorExposureMinorUnits: number;
	readonly secretCustodyAvailable: boolean;
};

export class ResourceDefinitionError extends Error {
	readonly code = "INVALID_RESOURCE_DEFINITION" as const;
	readonly definitionId: string;

	constructor(definitionId: string, detail: string) {
		super(`resource definition ${definitionId}: ${detail}`);
		this.name = "ResourceDefinitionError";
		this.definitionId = definitionId;
	}
}

function declaredSemantics(definition: ResourceDefinition) {
	const semantics = definition.semantics;
	if (
		semantics !== undefined &&
		semantics.schemaVersion !== RESOURCE_DEFINITION_SCHEMA
	) {
		throw new ResourceDefinitionError(
			definition.id,
			`unsupported semantics schemaVersion ${String(semantics.schemaVersion)}`,
		);
	}
	return semantics;
}

export function parseProfileDefinition(
	definition: ResourceDefinition,
): ResourceDefinition {
	const semantics = declaredSemantics(definition);
	if (semantics === undefined) {
		throw new ResourceDefinitionError(
			definition.id,
			"provider product semantics are required",
		);
	}

	if (semantics.implementsProfiles.length === 0) {
		throw new ResourceDefinitionError(
			definition.id,
			"declares semantics but implements no capability profile",
		);
	}
	if (
		semantics.claimActionCount < 0 ||
		!Number.isInteger(semantics.claimActionCount)
	) {
		throw new ResourceDefinitionError(
			definition.id,
			"claimActionCount must be a non-negative integer",
		);
	}
	if (semantics.sponsorExposureMinorUnits < 0) {
		throw new ResourceDefinitionError(
			definition.id,
			"sponsorExposureMinorUnits must not be negative",
		);
	}
	if (semantics.executorRef.length === 0) {
		throw new ResourceDefinitionError(
			definition.id,
			"declares semantics but names no executor",
		);
	}
	return definition;
}

export function toSelectionCandidate(
	definition: ResourceDefinition,
): SelectionCandidate | undefined {
	return profileProduct(definition)?.candidate;
}

export function profileProduct(definition: ResourceDefinition) {
	const semantics = declaredSemantics(definition);
	if (semantics === undefined) return undefined;
	const candidate: SelectionCandidate = {
		definitionId: definition.id,
		providerId: definition.providerId,
		implementsProfiles: semantics.implementsProfiles,
		runtimeModels: semantics.runtimeModels,
		structuredCapabilities: semantics.structuredCapabilities,
		producesBindingProfiles: semantics.producesBindingProfiles,
		migrationProfiles: semantics.migrationProfiles,
		providerClass: semantics.providerClass,
		...(semantics.evidenceExpiresAtMs !== undefined
			? { evidenceExpiresAtMs: semantics.evidenceExpiresAtMs }
			: undefined),
		evidenceSignatureValid: semantics.evidenceSignatureValid,
		creatorAuthorityAfterClaim: semantics.creatorAuthorityAfterClaim,
		claimAtomicity: semantics.claimAtomicity,
		claimActionCount: semantics.claimActionCount,
		continuity: semantics.continuity,
		supportsExport: semantics.supportsExport,
		supportsRotation: semantics.supportsRotation,
		supportsRevocation: semantics.supportsRevocation,
		sponsorExposureMinorUnits: semantics.sponsorExposureMinorUnits,
		hasRegisteredDriver: semantics.executorRef.length > 0,
		secretCustodyAvailable: semantics.secretCustodyAvailable,
	};
	return { semantics, candidate };
}
