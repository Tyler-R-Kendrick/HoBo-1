import { offering, type TrafficRoutingProviderProfile } from "@hobo/core";

export const AWS_TRAFFIC_ROUTING_PROFILE: TrafficRoutingProviderProfile = {
	provider: "aws",
	offerings: [
		offering("lb.lifecycle", {
			stability: "preview",
			features: ["alb", "nlb", "declaration"],
		}),
		offering("lb.weighted", {
			stability: "preview",
			features: ["target-group-weights", "declaration"],
		}),
		offering("lb.health", {
			stability: "preview",
			features: ["target-health", "declaration"],
		}),
		offering("dns.weighted", {
			stability: "preview",
			features: ["route53", "declaration"],
		}),
		offering("observe.health", {
			stability: "preview",
			features: ["declaration"],
		}),
		offering("inprocess.weighted", {
			features: ["fallback-floor"],
		}),
	],
	fallbacks: ["inprocess.weighted"],
};

export const AWS_TRAFFIC_ROUTING_OFFERING_IDS = Object.freeze(
	AWS_TRAFFIC_ROUTING_PROFILE.offerings.map((entry) => entry.id),
);
