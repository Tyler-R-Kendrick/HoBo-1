import type {
	CapabilityPortKind,
	CostSignal as CoreCostSignal,
} from "@hobo/core";
import type { JsonObject } from "@hobo/core/json";

export type Outputs = Record<string, string>;
export type PortRequest = { port: CapabilityPortKind; features?: string[] };
export type Match =
	| { kind: "full" }
	| { kind: "partial"; missing: string[] }
	| { kind: "none" };
export type CostSignal = Omit<CoreCostSignal, "freeTier">;
export type Capability = {
	port: CapabilityPortKind;
	satisfies(req: PortRequest): Match;
	estimateCost(req: PortRequest): CostSignal;
};
export type ResourcePlan = {
	name: string;
	port: CapabilityPortKind;
	require?: string[];
	prefer?: string[];
	options?: JsonObject;
};
export type ProviderClient = {
	port: CapabilityPortKind;
	resourceClass: string;
	providerService: string;
	bindings: Outputs;
};
export type CapabilityManifest = {
	providerId: string;
	published: Record<string, string>;
	capabilities: unknown;
	auth: unknown;
	cost: unknown;
};
export type CloudProvider = {
	id: string;
	regions: string[];
	capabilities: Capability[];
	realize(plan: ResourcePlan): { iac?: unknown; driver?: unknown };
	capabilityManifest(): CapabilityManifest;
	client(port: CapabilityPortKind, outputs: Outputs): ProviderClient;
};
