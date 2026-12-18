import {
	DELIVERY_RECONCILER_MODES,
	type DeliveryReconcilerMode,
	type DeliveryPolicy as KernelDeliveryPolicy,
	type DeliveryPublisher as KernelDeliveryPublisher,
} from "@hobo/core";
import type {
	GuestResolutionEvidence,
	GuestResolutionInput,
} from "./guest-evidence.js";

// public-contract: the broker wire schema version every receipt/rejection pins.
export const BROKER_SCHEMA_VERSION = "hobo.broker/v1";

export const SCOPE_KINDS = ["bindle", "camp", "yard", "junction"] as const;
export type ScopeKind = (typeof SCOPE_KINDS)[number];

export const PLACEMENT_OBJECTIVES = ["min-cost", "pinned"] as const;
export type PlacementObjective = (typeof PLACEMENT_OBJECTIVES)[number];

export type ConnectorKind = string;

export const REJECTION_PLANES = [
	"policy",
	"contracts",
	"billing",
	"placement",
	"connectors",
	"residency",
] as const;
export type RejectionPlane = (typeof REJECTION_PLANES)[number];

export const SCALE_DIRECTIONS = ["up", "down", "zero"] as const;
export type ScaleDirection = (typeof SCALE_DIRECTIONS)[number];

// public-contract: how a Camp converges (ADR-0182 D14). Neutral: the broker
export const RECONCILER_MODES = DELIVERY_RECONCILER_MODES;
export type ReconcilerModeName = DeliveryReconcilerMode;

export type DeliveryRouteLabel = "in-proc" | "agent" | `publisher:${string}`;

// domain-view: branded canonical digest of a parsed BrokerPolicySet; wire form is the policy_hash field of ResolutionReceipt in data-models/broker.proto.
export type PolicyHash = string & { readonly __brand: "PolicyHash" };

// domain-view: parsed per-scope placement policy; wire form is PlacementPolicy in data-models/broker.proto.
export interface PlacementPolicy {
	id: string;
	scopeKind: ScopeKind;
	objective: PlacementObjective;
	pinnedProviderId?: string;
	allowedProviders: readonly string[];
	deniedProviders: readonly string[];
	allowedRegions: readonly string[];
	requireExplicitCamps: boolean;
}

// domain-view: parsed billing enforcement policy; wire form is BillingPolicy in data-models/broker.proto.
export interface BillingPolicy {
	quota: string;
	quotaUsed: number;
	quotaLimit: number;
	budgetUsd: number;
	spendCapUsd: number;
	budgetUnlimited?: boolean;
	spendCapUnlimited?: boolean;
}

// domain-view: parsed cd-gitops publisher reference; wire form is DeliveryPublisher in data-models/broker.proto.
export type DeliveryPublisher = KernelDeliveryPublisher;

// domain-view: parsed (neutral) delivery-plane policy; wire form is DeliveryPolicy in data-models/broker.proto.
export type DeliveryPolicy = KernelDeliveryPolicy;

// domain-view: parsed connector registration; wire form is ConnectorConfig in data-models/broker.proto.
export interface ConnectorConfig {
	id: string;
	kind: ConnectorKind;
	displayName: string;
	settings: Readonly<Record<string, string>>;
	credentialRef?: string;
	enabled: boolean;
}

// domain-view: the parsed policy state the broker maintains; wire form is BrokerPolicySet in data-models/broker.proto.
export interface BrokerPolicySet {
	schemaVersion: typeof BROKER_SCHEMA_VERSION;
	brokerId: string;
	placementPolicies: readonly PlacementPolicy[];
	billing: BillingPolicy;
	delivery: DeliveryPolicy;
	requiredConnectorKinds: readonly ConnectorKind[];
}

// domain-view: parsed topology scope of a request; wire form is TopologyScope in data-models/broker.proto.
export interface TopologyScope {
	bindleId: string;
	campId?: string;
	yardId?: string;
	junctionId?: string;
}

// domain-view: parsed per-resource requirement; wire form is ResourceRequirement in data-models/broker.proto.
export interface ResourceRequirement {
	resourceId: string;
	port: string;
	features: readonly string[];
	region?: string;
}

// domain-view: parsed brokering command; wire form is BrokerRequest in data-models/broker.proto.
export interface BrokerRequest {
	schemaVersion: typeof BROKER_SCHEMA_VERSION;
	requestId: string;
	scope: TopologyScope;
	requirements: readonly ResourceRequirement[];
	spendEstimateUsd: number;
	guest?: GuestResolutionInput;
}

// domain-view: one decided placement; wire form is PlacementDecision in data-models/broker.proto.
export interface PlacementDecision {
	resourceId: string;
	providerId: string;
	definitionId: string;
	region: string;
	sku: string;
	unit: string;
	marginalPrice: string;
	pricingStatus: "unknown" | "estimate" | "verified-zero";
}

// domain-view: accepted-resolution receipt; wire form is ResolutionReceipt in data-models/broker.proto.
export interface ResolutionReceipt {
	schemaVersion: typeof BROKER_SCHEMA_VERSION;
	requestId: string;
	brokerId: string;
	catalogHash: string;
	policyHash: PolicyHash;
	placementPolicyId: string;
	placements: readonly PlacementDecision[];
	stationId: string;
	railHash: string;
	guest?: GuestResolutionEvidence;
	quoteHash?: string;
	pricingBindingDigest?: string;
	authorizedUsd?: number;
}

// domain-view: machine-readable per-plane refusal; wire form is RejectionReason in data-models/broker.proto.
export interface RejectionReason {
	plane: RejectionPlane;
	code: string;
	message: string;
}

// domain-view: refused-resolution record; wire form is ResolutionRejection in data-models/broker.proto.
export interface ResolutionRejection {
	schemaVersion: typeof BROKER_SCHEMA_VERSION;
	requestId: string;
	brokerId: string;
	policyHash: PolicyHash;
	reasons: readonly RejectionReason[];
	stationId: string;
	railHash: string;
}

// domain-view: parsed spin-up/spin-down command; wire form is ScaleDirective in data-models/broker.proto.
export interface ScaleDirective {
	resourceId: string;
	direction: ScaleDirection;
	replicas: number;
}

export interface BrokerCatalogDefinition {
	id: string;
	providerId: string;
	port: string;
	features: readonly string[];
	regions: readonly string[];
	cost: {
		sku: string;
		unit: string;
		marginalPrice: string;
		pricingStatus?: "unknown" | "estimate" | "verified-zero";
	};
	satisfies(req: { port: string; features?: string[] }): {
		kind: string;
		missing?: string[];
	};
}

export interface BrokerCatalog {
	catalogHash: string;
	definitions(): BrokerCatalogDefinition[];
}
