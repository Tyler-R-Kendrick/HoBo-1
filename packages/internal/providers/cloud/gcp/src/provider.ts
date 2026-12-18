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
	COST_FACTS,
	DEFAULT_REGIONS,
	GCP_PROVIDER_ID,
	publishCapabilityManifest,
} from "./manifest.js";
import { realizeResourcePlan } from "./realize.js";

export interface GcpProviderOptions {
	regions?: string[];
}

export function createGcpProvider(
	options: GcpProviderOptions = {},
): CloudProvider {
	const regions = options.regions ?? DEFAULT_REGIONS;

	return createPublishedProvider({
		id: GCP_PROVIDER_ID,
		name: "gcp",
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
