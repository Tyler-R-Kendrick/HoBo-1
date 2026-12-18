import {
	createPublishedProvider,
	monthlyRate,
} from "@hobo/core/provider-mapping";
import {
	EQUIVALENCE_CLASSES,
	INITIAL_CAPABILITY_PORTS,
} from "./equivalence.js";
import {
	COST_FACTS,
	DEFAULT_REGIONS,
	LAKEBED_PROVIDER_ID,
	publishCapabilityManifest,
} from "./manifest.js";
import { realizeResourcePlan } from "./realize.js";
import type { CloudProvider } from "./types.js";

export interface LakebedProviderOptions {
	regions?: string[];
}

export function createLakebedProvider(
	options: LakebedProviderOptions = {},
): CloudProvider {
	const regions = options.regions ?? DEFAULT_REGIONS;

	return createPublishedProvider({
		id: LAKEBED_PROVIDER_ID,
		name: "lakebed",
		regions,
		published: publishCapabilityManifest({ regions }),
		classes: EQUIVALENCE_CLASSES,
		keys: INITIAL_CAPABILITY_PORTS,
		estimateCost(key) {
			return {
				pricingStatus: "estimate",
				currency: "USD",
				...monthlyRate(COST_FACTS[key]),
			};
		},
		realize: realizeResourcePlan,
	});
}
