import type { CiProviderContract } from "../../src/provider-contract.js";

export const departmentRunner: CiProviderContract = {
	acceptsPolicy: (policy) => policy.settings?.queue === "short",
	validateOffer(offer) {
		if (offer.backend !== "private-worker")
			throw new Error("unexpected worker");
	},
	workflowBridge: () => true,
	isolated: () => false,
	abortIsolated: () => false,
	retireIsolated: false,
	settlement: "minutes",
};
