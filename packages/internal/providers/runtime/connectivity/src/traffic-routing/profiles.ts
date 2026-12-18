import { CLOUDFLARE_TRAFFIC_ROUTING_PROFILE } from "@hobo/cloud-cloudflare/traffic-routing";

export { CLOUDFLARE_TRAFFIC_ROUTING_PROFILE } from "@hobo/cloud-cloudflare/traffic-routing";

import { VERCEL_TRAFFIC_ROUTING_PROFILE } from "@hobo/cloud-vercel/traffic-routing";

export { VERCEL_TRAFFIC_ROUTING_PROFILE } from "@hobo/cloud-vercel/traffic-routing";

import { LAKEBED_TRAFFIC_ROUTING_PROFILE } from "@hobo/cloud-lakebed/traffic-routing";

export { LAKEBED_TRAFFIC_ROUTING_PROFILE } from "@hobo/cloud-lakebed/traffic-routing";

import { NETLIFY_TRAFFIC_ROUTING_PROFILE } from "@hobo/cloud-netlify/traffic-routing";

export { NETLIFY_TRAFFIC_ROUTING_PROFILE } from "@hobo/cloud-netlify/traffic-routing";

import { offering, type TrafficRoutingProviderProfile } from "@hobo/core";

export const SIMPLE_TRAFFIC_ROUTING_PROFILE: TrafficRoutingProviderProfile = {
	provider: "simple",
	offerings: [offering("inprocess.weighted", { features: ["static-weights"] })],
	fallbacks: [],
};

export const FUNNEL_TRAFFIC_ROUTING_PROFILE: TrafficRoutingProviderProfile = {
	provider: "funnel",
	offerings: [
		offering("overlay.publish", { features: ["publishGateway"] }),
		offering("overlay.publish.multi", {
			features: ["weighted-select", "primary-public-tip"],
		}),
		offering("overlay.funnel", { features: ["publishFunnel"] }),
		offering("overlay.funnel.multi", {
			features: ["weighted-select", "primary-public-tip"],
		}),
		offering("inprocess.weighted", { features: ["selection"] }),
	],
	fallbacks: ["inprocess.weighted"],
};

export const BUILTIN_TRAFFIC_ROUTING_PROFILES: readonly TrafficRoutingProviderProfile[] =
	[
		SIMPLE_TRAFFIC_ROUTING_PROFILE,
		CLOUDFLARE_TRAFFIC_ROUTING_PROFILE,
		VERCEL_TRAFFIC_ROUTING_PROFILE,
		LAKEBED_TRAFFIC_ROUTING_PROFILE,
		FUNNEL_TRAFFIC_ROUTING_PROFILE,
		NETLIFY_TRAFFIC_ROUTING_PROFILE,
	];
