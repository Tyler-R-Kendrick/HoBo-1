import type { CloudProvider } from "@hobo/core";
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
	HETZNER_PROVIDER_ID,
	publishCapabilityManifest,
} from "./manifest.js";
import { realizeResourcePlan } from "./realize.js";

export interface HetznerProviderOptions {
	regions?: string[];
}

export function createHetznerProvider(
	options: HetznerProviderOptions = {},
): CloudProvider {
	const regions = options.regions ?? DEFAULT_REGIONS;

	return createPublishedProvider({
		id: HETZNER_PROVIDER_ID,
		name: "hetzner",
		regions,
		published: publishCapabilityManifest({ regions }),
		classes: EQUIVALENCE_CLASSES,
		keys: INITIAL_CAPABILITY_PORTS,
		estimateCost(key) {
			return {
				currency: "USD",
				pricingStatus: "estimate",
				...monthlyRate(COST_FACTS[key]),
			};
		},
		realize: realizeResourcePlan,
	});
}
