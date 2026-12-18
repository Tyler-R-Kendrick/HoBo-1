import type { CloudProvider } from "@hobo/core";
import { createPublishedProvider } from "@hobo/core/provider-mapping";
import {
	EQUIVALENCE_CLASSES,
	INITIAL_CAPABILITY_PORTS,
} from "./equivalence.js";
import {
	CLOUDFLARE_PROVIDER_ID,
	publishCapabilityManifest,
} from "./manifest.js";
import { realizeResourcePlan } from "./realize.js";

export const DEFAULT_COLOS = ["WNAM", "ENAM", "WEUR"];

const COST_FACTS = {
	"web/service": { sku: "cloudflare.workers.request", unit: "request" },
	kv: { sku: "cloudflare.kv.read", unit: "operation" },
	objectStore: { sku: "cloudflare.r2.storage.gb-month", unit: "GB-month" },
	queue: { sku: "cloudflare.queues.operation", unit: "operation" },
	schedule: { sku: "cloudflare.workers.cron-trigger", unit: "invocation" },
} as const;

export interface CloudflareProviderOptions {
	colos?: string[];
}

export function createCloudflareProvider(
	options: CloudflareProviderOptions = {},
): CloudProvider {
	const colos = options.colos ?? DEFAULT_COLOS;

	return createPublishedProvider({
		id: CLOUDFLARE_PROVIDER_ID,
		name: "cloudflare",
		regions: colos,
		published: publishCapabilityManifest({ colos }),
		classes: EQUIVALENCE_CLASSES,
		keys: INITIAL_CAPABILITY_PORTS,
		estimateCost(key) {
			const { sku, unit } = COST_FACTS[key];
			return {
				currency: "USD",
				sku,
				unit,
				marginalPrice: "0.0000",
				pricingStatus: "unknown",
				freeTier: { unit, included: 0, reset: "unknown" },
			};
		},
		realize: realizeResourcePlan,
	});
}
