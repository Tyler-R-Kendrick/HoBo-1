import { STANDARD_RECIPE_TERMS } from "@hobo/cloud-defaults/deployment-recipes";
import { type RecipeTerms, readRecipeTerms } from "@hobo/manifest-recipes";

const recipes = STANDARD_RECIPE_TERMS.map(readRecipeTerms);

export const RECIPE_TERMS_SCHEMA = "hobo.site.recipe-terms/v1";

export type RecipePlacementTerm = {
	readonly placementId: string;
	readonly primitive: string;
	readonly capabilityRef: string;
	readonly profileId: string;
	readonly productDefinitionId: string;
	readonly runtimeModel: string | null;
	readonly claimMode: string;
	readonly claimActionCount: number;
	readonly claimDeadlineMsFromStart: number | null;
	readonly creatorAuthorityAfterClaim: string;
};

export type RecipeTerm = {
	readonly recipeId: string;
	readonly displayName: string;
	readonly description: string;
	readonly providerIds: readonly string[];
	readonly primitives: readonly string[];
	readonly claimActionCount: number;
	readonly earliestClaimDeadlineMs: number | null;
	readonly claimKind: string;
	readonly persistence: string;
	readonly realtime: string;
	readonly credentialCustody: string;
	readonly bootstrapFunding: string;
	readonly bootstrapClasses: readonly string[];
	readonly cleanupPolicies: readonly string[];
	readonly sponsoredCostCapMinorUnits: number;
	readonly sourceDisclosure: string;
	readonly requiredConsents: readonly string[];
	readonly offerTtlMs: number;
	readonly placements: readonly RecipePlacementTerm[];
};

export type RecipeTermsArtifact = {
	readonly schema: typeof RECIPE_TERMS_SCHEMA;
	readonly recipes: readonly RecipeTerm[];
};

function unique(values: readonly string[]): readonly string[] {
	return [...new Set(values)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function termsFor(recipe: RecipeTerms): RecipeTerm {
	const deadlines = recipe.placements
		.map((placement) => placement.claim.deadlineMsFromStart)
		.filter((value): value is number => Number.isFinite(value));

	return {
		recipeId: recipe.id,
		displayName: recipe.displayName,
		description: recipe.description,
		providerIds: unique(recipe.yards.map((yard) => yard.providerId)),
		primitives: unique(
			recipe.placements.map((placement) => placement.primitive),
		),
		claimActionCount: recipe.placements.reduce(
			(total, placement) => total + placement.claim.actionCount,
			0,
		),
		earliestClaimDeadlineMs:
			deadlines.length === 0 ? null : Math.min(...deadlines),
		claimKind: recipe.delivers.claimKind,
		persistence: recipe.delivers.persistence,
		realtime: recipe.delivers.realtime,
		credentialCustody: recipe.delivers.credentialCustody,
		bootstrapFunding: recipe.delivers.bootstrap,
		bootstrapClasses: unique(
			recipe.yards.map((yard) => yard.lease.bootstrapClass),
		),
		cleanupPolicies: unique(
			recipe.yards.map((yard) => yard.lease.cleanupPolicy),
		),
		sponsoredCostCapMinorUnits: recipe.bootstrap.sponsoredCostCapMinorUnits,
		sourceDisclosure: recipe.bootstrap.sourceDisclosure,
		requiredConsents: [...recipe.bootstrap.requiredConsents],
		offerTtlMs: recipe.bootstrap.offerTtlMs,
		placements: recipe.placements.map((placement) => ({
			placementId: placement.placementId,
			primitive: placement.primitive,
			capabilityRef: placement.capabilityRef,
			profileId: placement.satisfiesProfileId,
			productDefinitionId: placement.productDefinitionId,
			runtimeModel: placement.runtimeModel ?? null,
			claimMode: placement.claim.mode,
			claimActionCount: placement.claim.actionCount,
			claimDeadlineMsFromStart: placement.claim.deadlineMsFromStart ?? null,
			creatorAuthorityAfterClaim: placement.claim.creatorAuthorityAfterClaim,
		})),
	};
}

export function deriveRecipeTerms(): RecipeTermsArtifact {
	return {
		schema: RECIPE_TERMS_SCHEMA,
		recipes: [...recipes]
			.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
			.map(termsFor),
	};
}
