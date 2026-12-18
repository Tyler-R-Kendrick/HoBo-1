import {
	createYardEventFold,
	type NormalizedYardEvent,
	type YardSignal,
} from "@hobo/core/provider-mapping";
export const GCP_EVENT_STORE_RESOLVER_ID = "gcp.yard.event-store/v1" as const;
export type GcpProviderNativeSignal = YardSignal<"gcp">;
export type GcpYardEvent = NormalizedYardEvent;
const gcpYardFold = createYardEventFold({
	resolverId: GCP_EVENT_STORE_RESOLVER_ID,
	providerId: "gcp",
	label: "GCP",
	progress: ["network.created", "compute.networks.create"],
	provisioned: ["cloudRun.service.created", "run.services.create"],
	ready: "cloudRun.ready",
	progressRefs: [["network", "name"], ["projectRef"]],
	provisionedRefs: [["serviceName", "id"], ["projectRef"]],
	provisionedId: "serviceName",
	readyId: "serviceName",
	normalizeCapability: "gcp.control-plane-signal-normalize",
	region: "us-central1",
	host: "managed-http-runtime",
	properties: ["projectRef"],
});

export const {
	normalize: normalizeGcpYardSignal,
	descriptor: gcpEventStoreFoldDescriptor,
} = gcpYardFold;
