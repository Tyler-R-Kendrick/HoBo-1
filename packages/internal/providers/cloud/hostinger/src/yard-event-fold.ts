import {
	createYardEventFold,
	type NormalizedYardEvent,
	type YardSignal,
} from "@hobo/core/provider-mapping";
export const HOSTINGER_EVENT_STORE_RESOLVER_ID =
	"hostinger.yard.event-store/v1" as const;
export type HostingerProviderNativeSignal = YardSignal<"hostinger">;
export type HostingerYardEvent = NormalizedYardEvent;
const hostingerYardFold = createYardEventFold({
	resolverId: HOSTINGER_EVENT_STORE_RESOLVER_ID,
	providerId: "hostinger",
	label: "Hostinger",
	progress: ["dns.zone.created"],
	provisioned: ["vps.created"],
	ready: "vps.running",
	progressRefs: [["zoneId", "id"], ["accountRef"]],
	provisionedRefs: [["virtualMachineId", "id"], ["zoneId"]],
	provisionedId: "virtualMachineId",
	readyId: "virtualMachineId",
	normalizeCapability: "hostinger.control-plane-signal-normalize",
	region: "phx",
	host: "managed-http-runtime",
	properties: ["accountRef", "zoneId"],
});

export const {
	normalize: normalizeHostingerYardSignal,
	descriptor: hostingerEventStoreFoldDescriptor,
} = hostingerYardFold;
