import type { Offer } from "./_generated/ci_pb.js";
import type { CiPolicyProvider } from "./_generated/policy_pb.js";

export interface CiProviderContract {
	validateOffer(offer: Offer): void;
	acceptsPolicy(policy: CiPolicyProvider): boolean;
	workflowBridge(offer: Offer): boolean;
	isolated(offer: Offer): boolean;
	abortIsolated(offer: Offer | undefined): boolean;
	retireIsolated: boolean;
	settlement: "minutes" | "native";
}

export type CiProviderRegistry = ReadonlyMap<string, CiProviderContract>;
