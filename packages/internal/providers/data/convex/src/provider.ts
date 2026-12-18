import {
	createPublishedProvider,
	monthlyRate,
} from "@hobo/core/provider-mapping";
import {
	EQUIVALENCE_CLASSES,
	INITIAL_CAPABILITY_PORTS,
} from "./equivalence.js";
import {
	CONVEX_PROVIDER_ID,
	COST_FACTS,
	DEFAULT_REGIONS,
	publishCapabilityManifest,
} from "./manifest.js";
import { realizeResourcePlan } from "./realize.js";
import type { CloudProvider } from "./types.js";

export interface ConvexProviderOptions {
	regions?: string[];
}

export function createConvexProvider(
	options: ConvexProviderOptions = {},
): CloudProvider {
	const regions = options.regions ?? DEFAULT_REGIONS;

	return createPublishedProvider({
		id: CONVEX_PROVIDER_ID,
		name: "convex",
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
