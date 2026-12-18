import { createHash } from "node:crypto";
import type { JsonObject, JsonValue } from "@hobo/core";
import { isJsonObject } from "@hobo/core/json";
import {
	DEPLOYMENT_PLAN_SCHEMA,
	type DeploymentPlanAuthoring as DeploymentPlan,
} from "@hobo/manifest-plan";

export {
	type Negotiation,
	type ParsedPlacementAffinityRule,
	type ParsedPlacementCriteria,
	type ParsedPlacementPickN,
	type ParsedPlacementPropertySelector,
	type ParsedPlacementSpread,
	type ParsedResourceIntent,
	type PlacementAffinityMode,
	type PlacementAffinityRule,
	type PlacementCriteria,
	type PlacementPickN,
	type PlacementPropertySelector,
	type PlacementScope,
	type PlacementSelectorOp,
	type PlacementSpread,
	parseResourceIntent,
	type ResourceIntent,
	ResourceIntentError,
	toResourceIntent,
} from "@hobo/manifest-declaration";
export { DEPLOYMENT_PLAN_SCHEMA };

// domain-view:
export type CapabilityVerdict =
	| { kind: "full" }
	| { kind: "partial"; missing: string[] }
	| { kind: "none" };

export type {
	DeploymentPlanAuthoring as DeploymentPlan,
	ResourcePlanAuthoring as ResourcePlan,
} from "@hobo/manifest-plan";

// domain-view:
export interface RankedCandidate {
	definitionId: string;
	providerId: string;
	specificity: number;
	priority: number;
}

// domain-view:
export interface RejectedCandidate {
	definitionId: string;
	reason: string;
}

// domain-view:
export interface FinancialRoutingDisclosure {
	budgetEvaluation: "eligibility-checked" | "not-evaluated";
	budgetReservation: "not-created";
	pricingSource: "hosting-quote" | "catalog";
	rankingOrder: ["specificity", "priority", "price", "definition-id"];
	unpricedCandidates: string[];
	unparseableCandidates: string[];
	costOptimumClaimed: false;
}

// domain-view:
export interface MatchDecided {
	deploymentId: string;
	resource: string;
	winner: string;
	providerId: string;
	port: string;
	specificity: number;
	rejectedCandidates: RejectedCandidate[];
	ranking: RankedCandidate[];
	tie: boolean;
	objective: string;
	region?: string;
	rationale: string;
	financialRouting: FinancialRoutingDisclosure;
	catalogContentHash: string;
	productId?: string;
	appliedRows?: readonly string[];
	realizationParameters?: Readonly<JsonObject>;
	nonPortableRows?: readonly string[];
}

// domain-view:
export interface PlanRemediation {
	resource: string;
	code: string;
	requiredPort: string;
	requiredFeatures: string[];
	missing: string[];
	suggestedProvider?: string;
	remediation: string;
}

export function isCloudPlanObjective(objective: string): boolean {
	return objective === "min-cost" || objective === "maximize-credits";
}

export type PlanHash = `sha256:${string}`;

function sortKeys(value: JsonValue | DeploymentPlan): JsonValue {
	if (Array.isArray(value)) return value.map(sortKeys);
	if (value && isJsonObject(value)) {
		return Object.fromEntries(
			Object.keys(value)
				.sort()
				.map((key) => [key, sortKeys(value[key])]),
		);
	}
	return value as JsonValue;
}

export function canonicalPlanJson(plan: DeploymentPlan): string {
	return JSON.stringify(sortKeys(plan));
}

export function hashDeploymentPlan(plan: DeploymentPlan): PlanHash {
	const digest = createHash("sha256")
		.update(canonicalPlanJson(plan))
		.digest("hex");
	return `sha256:${digest}`;
}
