import {
	createYardEventFold,
	type NormalizedYardEvent,
	type YardSignal,
} from "@hobo/core/provider-mapping";
export const DIGITALOCEAN_EVENT_STORE_RESOLVER_ID =
	"digitalocean.yard.event-store/v1" as const;
export type DigitalOceanProviderNativeSignal = YardSignal<"digitalocean">;
export type DigitalOceanYardEvent = NormalizedYardEvent;
const digitaloceanYardFold = createYardEventFold({
	resolverId: DIGITALOCEAN_EVENT_STORE_RESOLVER_ID,
	providerId: "digitalocean",
	label: "DigitalOcean",
	progress: ["vpc.created"],
	provisioned: ["app.created"],
	ready: "app.active",
	progressRefs: [["vpcUuid", "id"], ["teamRef"]],
	provisionedRefs: [["appId", "id"], ["vpcUuid"]],
	provisionedId: "appId",
	readyId: "appId",
	normalizeCapability: "digitalocean.control-plane-signal-normalize",
	region: "nyc3",
	host: "managed-http-runtime",
	properties: ["teamRef", "vpcUuid"],
});

export const {
	normalize: normalizeDigitalOceanYardSignal,
	descriptor: digitaloceanEventStoreFoldDescriptor,
} = digitaloceanYardFold;
