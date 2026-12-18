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
	HOSTINGER_PROVIDER_ID,
	publishCapabilityManifest,
} from "./manifest.js";
import { realizeResourcePlan } from "./realize.js";

export interface HostingerProviderOptions {
	regions?: string[];
}

export function createHostingerProvider(
	options: HostingerProviderOptions = {},
): CloudProvider {
	const regions = options.regions ?? DEFAULT_REGIONS;

	return createPublishedProvider({
		id: HOSTINGER_PROVIDER_ID,
		name: "hostinger",
		regions,
		published: publishCapabilityManifest({ regions }),
		classes: EQUIVALENCE_CLASSES,
		keys: INITIAL_CAPABILITY_PORTS,
		estimateCost(key) {
			const fact = COST_FACTS[key];
			return {
				currency: "USD",
				pricingStatus: Number(fact.marginalPrice) > 0 ? "estimate" : "unknown",
				...monthlyRate(fact),
			};
		},
		realize: realizeResourcePlan,
	});
}
