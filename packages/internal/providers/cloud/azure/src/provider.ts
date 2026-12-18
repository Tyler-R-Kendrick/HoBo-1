import type { CloudProvider } from "@hobo/core";
import {
	createPublishedProvider,
	estimateNonzeroMonthlyRate,
} from "@hobo/core/provider-mapping";
import {
	EQUIVALENCE_CLASSES,
	INITIAL_CAPABILITY_PORTS,
} from "./equivalence.js";
import {
	AZURE_PROVIDER_ID,
	COST_FACTS,
	DEFAULT_REGIONS,
	publishCapabilityManifest,
} from "./manifest.js";
import { realizeResourcePlan } from "./realize.js";

export interface AzureProviderOptions {
	regions?: string[];
}

export function createAzureProvider(
	options: AzureProviderOptions = {},
): CloudProvider {
	const regions = options.regions ?? DEFAULT_REGIONS;

	return createPublishedProvider({
		id: AZURE_PROVIDER_ID,
		name: "azure",
		regions,
		published: publishCapabilityManifest({ regions }),
		classes: EQUIVALENCE_CLASSES,
		keys: INITIAL_CAPABILITY_PORTS,
		estimateCost(key) {
			return estimateNonzeroMonthlyRate(COST_FACTS[key]);
		},
		realize: realizeResourcePlan,
	});
}
