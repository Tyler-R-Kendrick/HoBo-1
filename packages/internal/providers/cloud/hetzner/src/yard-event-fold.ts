import {
	createYardEventFold,
	type NormalizedYardEvent,
	type YardSignal,
} from "@hobo/core/provider-mapping";
export const HETZNER_EVENT_STORE_RESOLVER_ID =
	"hetzner.yard.event-store/v1" as const;
export type HetznerProviderNativeSignal = YardSignal<"hetzner">;
export type HetznerYardEvent = NormalizedYardEvent;
const hetznerYardFold = createYardEventFold({
	resolverId: HETZNER_EVENT_STORE_RESOLVER_ID,
	providerId: "hetzner",
	label: "Hetzner",
	progress: ["network.created"],
	provisioned: ["server.created"],
	ready: "server.running",
	progressRefs: [["networkId", "id"], ["projectRef"]],
	provisionedRefs: [["serverId", "id"], ["networkId"]],
	provisionedId: "serverId",
	readyId: "serverId",
	normalizeCapability: "hetzner.control-plane-signal-normalize",
	region: "fsn1",
	host: "managed-http-runtime",
	properties: ["projectRef", "networkId"],
});

export const {
	normalize: normalizeHetznerYardSignal,
	descriptor: hetznerEventStoreFoldDescriptor,
} = hetznerYardFold;
