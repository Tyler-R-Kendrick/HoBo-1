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
	DIGITALOCEAN_PROVIDER_ID,
	publishCapabilityManifest,
} from "./manifest.js";
import { realizeResourcePlan } from "./realize.js";

export interface DigitalOceanProviderOptions {
	regions?: string[];
}

export function createDigitalOceanProvider(
	options: DigitalOceanProviderOptions = {},
): CloudProvider {
	const regions = options.regions ?? DEFAULT_REGIONS;

	return createPublishedProvider({
		id: DIGITALOCEAN_PROVIDER_ID,
		name: "digitalocean",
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
