import { createHash } from "node:crypto";
import {
	DeliveryPolicyError,
	parseDeliveryPolicy as parseKernelDeliveryPolicy,
} from "@hobo/core";
import {
	cloneAsJson,
	isJsonNumber,
	isJsonObject,
	isJsonString,
	type JsonObject,
	type JsonValue,
} from "@hobo/core/json";

import {
	type BillingPolicy,
	BROKER_SCHEMA_VERSION,
	type BrokerPolicySet,
	type BrokerRequest,
	type DeliveryPolicy,
	PLACEMENT_OBJECTIVES,
	type PlacementObjective,
	type PlacementPolicy,
	type PolicyHash,
	type ResourceRequirement,
	SCOPE_KINDS,
	type ScopeKind,
	type TopologyScope,
} from "./types.js";

export class BrokerParseError extends Error {
	readonly code: string;

	constructor(code: string, message: string) {
		super(message);
		this.name = "BrokerParseError";
		this.code = code;
	}
}

function asRecord(input: JsonValue | undefined, code: string): JsonObject {
	if (input === null || !isJsonObject(input) || Array.isArray(input)) {
		throw new BrokerParseError(code, `${code}: expected an object`);
	}
	return input as JsonObject;
}

function requireString(
	value: JsonValue | undefined,
	code: string,
	field: string,
): string {
	if (!isJsonString(value) || value.length === 0) {
		throw new BrokerParseError(
			code,
			`${code}: ${field} must be a non-empty string`,
		);
	}
	return value;
}

function optionalString(value: JsonValue | undefined): string | undefined {
	return isJsonString(value) && value.length > 0 ? value : undefined;
}

function stringList(value: JsonValue | undefined): string[] {
	if (value === undefined) return [];
	if (!Array.isArray(value)) return [];
	return value.filter(
		(entry): entry is string => isJsonString(entry) && entry.length > 0,
	);
}

function nonNegativeNumber(
	value: JsonValue | undefined,
	fallback: number,
	code: string,
	field: string,
): number {
	if (value === undefined) return fallback;
	if (!isJsonNumber(value) || !Number.isFinite(value) || value < 0) {
		throw new BrokerParseError(code, `${code}: ${field} must be a number >= 0`);
	}
	return value;
}

export function parsePlacementPolicy(
	input: JsonValue | undefined,
): PlacementPolicy {
	const raw = asRecord(input, "invalid-placement-policy");
	const id = requireString(raw.id, "invalid-placement-policy", "id");
	const scopeKind = requireString(
		raw.scopeKind ?? raw.scope_kind,
		"invalid-placement-policy",
		"scopeKind",
	);
	if (!SCOPE_KINDS.includes(scopeKind as ScopeKind)) {
		throw new BrokerParseError(
			"invalid-scope-kind",
			`invalid-scope-kind: ${scopeKind} is not one of ${SCOPE_KINDS.join("|")}`,
		);
	}
	const objective = requireString(
		raw.objective,
		"invalid-placement-policy",
		"objective",
	);
	if (!PLACEMENT_OBJECTIVES.includes(objective as PlacementObjective)) {
		throw new BrokerParseError(
			"invalid-objective",
			`invalid-objective: ${objective} is not one of ${PLACEMENT_OBJECTIVES.join("|")}`,
		);
	}
	const pinnedProviderId = optionalString(
		raw.pinnedProviderId ?? raw.pinned_provider_id,
	);
	if (objective === "pinned" && pinnedProviderId === undefined) {
		throw new BrokerParseError(
			"pinned-provider-required",
			"pinned-provider-required: objective 'pinned' requires pinnedProviderId",
		);
	}
	return {
		id,
		scopeKind: scopeKind as ScopeKind,
		objective: objective as PlacementObjective,
		...(pinnedProviderId !== undefined ? { pinnedProviderId } : undefined),
		allowedProviders: stringList(raw.allowedProviders ?? raw.allowed_providers),
		deniedProviders: stringList(raw.deniedProviders ?? raw.denied_providers),
		allowedRegions: stringList(raw.allowedRegions ?? raw.allowed_regions),
		requireExplicitCamps:
			(raw.requireExplicitCamps ?? raw.require_explicit_camps) === true,
	};
}

export function parseBillingPolicy(
	input: JsonValue | undefined,
): BillingPolicy {
	const raw = asRecord(input, "invalid-billing-policy");
	const quota = requireString(raw.quota, "invalid-billing-policy", "quota");
	const quotaUsed = nonNegativeNumber(
		raw.quotaUsed ?? raw.quota_used,
		0,
		"invalid-billing-policy",
		"quotaUsed",
	);
	const quotaLimit = nonNegativeNumber(
		raw.quotaLimit ?? raw.quota_limit,
		0,
		"invalid-billing-policy",
		"quotaLimit",
	);
	if (quotaUsed > quotaLimit) {
		throw new BrokerParseError(
			"quota-overflow",
			`quota-overflow: quotaUsed ${quotaUsed} exceeds quotaLimit ${quotaLimit}`,
		);
	}
	return {
		quota,
		quotaUsed,
		quotaLimit,
		budgetUsd: nonNegativeNumber(
			raw.budgetUsd ?? raw.budget_usd,
			0,
			"invalid-billing-policy",
			"budgetUsd",
		),
		spendCapUsd: nonNegativeNumber(
			raw.spendCapUsd ?? raw.spend_cap_usd,
			0,
			"invalid-billing-policy",
			"spendCapUsd",
		),
		budgetUnlimited:
			raw.budgetUnlimited === true || raw.budget_unlimited === true,
		spendCapUnlimited:
			raw.spendCapUnlimited === true || raw.spend_cap_unlimited === true,
	};
}

export function parseDeliveryPolicy(
	input: JsonValue | undefined,
): DeliveryPolicy {
	try {
		return parseKernelDeliveryPolicy(input);
	} catch (error) {
		if (error instanceof DeliveryPolicyError)
			throw new BrokerParseError(error.code, error.message);
		throw error;
	}
}

export function parseBrokerPolicySet(
	input: JsonValue | undefined,
): BrokerPolicySet {
	const raw = asRecord(input, "invalid-policy-set");
	const schemaVersion = requireString(
		raw.schemaVersion ?? raw.schema_version,
		"invalid-policy-set",
		"schemaVersion",
	);
	if (schemaVersion !== BROKER_SCHEMA_VERSION) {
		throw new BrokerParseError(
			"unsupported-schema",
			`unsupported-schema: ${schemaVersion} is not ${BROKER_SCHEMA_VERSION}`,
		);
	}
	const placementRaw = raw.placementPolicies ?? raw.placement_policies;
	const placementPolicies = Array.isArray(placementRaw)
		? placementRaw.map(parsePlacementPolicy)
		: [];
	const requiredRaw = stringList(
		raw.requiredConnectorKinds ?? raw.required_connector_kinds,
	);
	for (const kind of requiredRaw) {
		if (!/^\S+$/u.test(kind)) {
			throw new BrokerParseError(
				"invalid-connector-kind",
				"invalid-connector-kind: expected a connector identifier",
			);
		}
	}
	if (raw.billing === undefined) {
		throw new BrokerParseError(
			"invalid-policy-set",
			"invalid-policy-set: billing is required — a policy set states its quota posture explicitly",
		);
	}
	return {
		schemaVersion: BROKER_SCHEMA_VERSION,
		brokerId: requireString(
			raw.brokerId ?? raw.broker_id,
			"invalid-policy-set",
			"brokerId",
		),
		placementPolicies,
		billing: parseBillingPolicy(raw.billing),
		delivery: parseDeliveryPolicy(
			raw.delivery ?? { reconcilerMode: "conductor" },
		),
		requiredConnectorKinds: requiredRaw,
	};
}

export function parseTopologyScope(
	input: JsonValue | undefined,
): TopologyScope {
	const raw = asRecord(input, "invalid-scope");
	const bindleId = requireString(
		raw.bindleId ?? raw.bindle_id,
		"invalid-scope",
		"bindleId",
	);
	const campId = optionalString(raw.campId ?? raw.camp_id);
	const yardId = optionalString(raw.yardId ?? raw.yard_id);
	const junctionId = optionalString(raw.junctionId ?? raw.junction_id);
	return {
		bindleId,
		...(campId !== undefined ? { campId } : undefined),
		...(yardId !== undefined ? { yardId } : undefined),
		...(junctionId !== undefined ? { junctionId } : undefined),
	};
}

export function parseResourceRequirement(
	input: JsonValue | undefined,
): ResourceRequirement {
	const raw = asRecord(input, "invalid-requirement");
	const region = optionalString(raw.region);
	return {
		resourceId: requireString(
			raw.resourceId ?? raw.resource_id,
			"invalid-requirement",
			"resourceId",
		),
		port: requireString(raw.port, "invalid-requirement", "port"),
		features: stringList(raw.features),
		...(region !== undefined ? { region } : undefined),
	};
}

export function parseBrokerRequest(
	input: JsonValue | undefined,
): BrokerRequest {
	const raw = asRecord(input, "invalid-request");
	if (raw.guest !== undefined) {
		throw new BrokerParseError(
			"guest-resolution-unavailable",
			"guest-resolution-unavailable: broker admission does not yet bind guest consent and claim evidence",
		);
	}
	const schemaVersion = requireString(
		raw.schemaVersion ?? raw.schema_version,
		"invalid-request",
		"schemaVersion",
	);
	if (schemaVersion !== BROKER_SCHEMA_VERSION) {
		throw new BrokerParseError(
			"unsupported-schema",
			`unsupported-schema: ${schemaVersion} is not ${BROKER_SCHEMA_VERSION}`,
		);
	}
	const requirementsRaw = raw.requirements;
	if (!Array.isArray(requirementsRaw) || requirementsRaw.length === 0) {
		throw new BrokerParseError(
			"empty-requirements",
			"empty-requirements: a broker request must place at least one resource",
		);
	}
	if (raw.scope === undefined) {
		throw new BrokerParseError(
			"invalid-request",
			"invalid-request: scope is required — a request names the bindle it places into",
		);
	}
	const camelEstimate = raw.spendEstimateUsd;
	const snakeEstimate = raw.spend_estimate_usd;
	if (
		camelEstimate !== undefined &&
		snakeEstimate !== undefined &&
		camelEstimate !== snakeEstimate
	) {
		throw new BrokerParseError(
			"invalid-request",
			"invalid-request: conflicting spendEstimateUsd spellings",
		);
	}
	const estimate = camelEstimate !== undefined ? camelEstimate : snakeEstimate;
	if (estimate === undefined) {
		throw new BrokerParseError(
			"invalid-request",
			"invalid-request: spendEstimateUsd is required, including for free work",
		);
	}
	const requirements = requirementsRaw.map(parseResourceRequirement);
	const resourceIds = new Set<string>();
	for (const requirement of requirements) {
		if (resourceIds.has(requirement.resourceId)) {
			throw new BrokerParseError(
				"duplicate-resource-id",
				`duplicate-resource-id: ${requirement.resourceId} occurs more than once`,
			);
		}
		resourceIds.add(requirement.resourceId);
	}
	return {
		schemaVersion: BROKER_SCHEMA_VERSION,
		requestId: requireString(
			raw.requestId ?? raw.request_id,
			"invalid-request",
			"requestId",
		),
		scope: parseTopologyScope(raw.scope),
		requirements,
		spendEstimateUsd: nonNegativeNumber(
			estimate,
			0,
			"invalid-request",
			"spendEstimateUsd",
		),
	};
}

export function policyHashOf(policies: BrokerPolicySet): PolicyHash {
	const canonical = JSON.stringify(
		cloneAsJson(policies),
		Object.keys(flatten(cloneAsJson(policies))).sort(),
	);
	const digest = createHash("sha256").update(canonical).digest("hex");
	return `sha256:${digest}` as PolicyHash;
}

function flatten(
	value: JsonValue | undefined,
	out: Record<string, true> = {},
): Record<string, true> {
	if (value === null || !isJsonObject(value)) return out;
	for (const [key, entry] of Object.entries(value as JsonObject)) {
		out[key] = true;
		flatten(entry, out);
	}
	return out;
}

const SPECIFICITY = {
	junction: 0,
	yard: 1,
	camp: 2,
	bindle: 3,
};

export interface EffectivePlacementPolicy extends PlacementPolicy {
	contributingPolicyIds: readonly string[];
}

export function effectivePlacementPolicy(
	policies: BrokerPolicySet,
	scope: TopologyScope,
): EffectivePlacementPolicy | undefined {
	const present = new Set<ScopeKind>(["bindle"]);
	if (scope.campId !== undefined) present.add("camp");
	if (scope.yardId !== undefined) present.add("yard");
	if (scope.junctionId !== undefined) present.add("junction");

	const applicable = policies.placementPolicies
		.filter((policy) => present.has(policy.scopeKind))
		.sort((a, b) => SPECIFICITY[a.scopeKind] - SPECIFICITY[b.scopeKind]);
	if (applicable.length === 0) return undefined;

	let merged: PlacementPolicy = applicable[0] as PlacementPolicy;
	for (const layer of applicable.slice(1)) {
		merged = {
			id: layer.id,
			scopeKind: layer.scopeKind,
			objective: layer.objective,
			...(layer.pinnedProviderId !== undefined
				? { pinnedProviderId: layer.pinnedProviderId }
				: merged.pinnedProviderId !== undefined && layer.objective === "pinned"
					? { pinnedProviderId: merged.pinnedProviderId }
					: undefined),
			allowedProviders:
				layer.allowedProviders.length > 0
					? layer.allowedProviders
					: merged.allowedProviders,
			allowedRegions:
				layer.allowedRegions.length > 0
					? layer.allowedRegions
					: merged.allowedRegions,
			deniedProviders: [
				...new Set([...merged.deniedProviders, ...layer.deniedProviders]),
			],
			requireExplicitCamps:
				merged.requireExplicitCamps || layer.requireExplicitCamps,
		};
	}
	return {
		...merged,
		contributingPolicyIds: applicable.map((policy) => policy.id),
	};
}
