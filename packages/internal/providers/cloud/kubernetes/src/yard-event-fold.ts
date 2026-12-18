import {
	createYardEventFold,
	type NormalizedYardEvent,
	type YardSignal,
} from "@hobo/core/provider-mapping";
export const KUBERNETES_EVENT_STORE_RESOLVER_ID =
	"kubernetes.yard.event-store/v1" as const;
export type KubernetesProviderNativeSignal = YardSignal<"kubernetes">;
export type KubernetesYardEvent = NormalizedYardEvent;
const kubernetesYardFold = createYardEventFold({
	resolverId: KUBERNETES_EVENT_STORE_RESOLVER_ID,
	providerId: "kubernetes",
	label: "Kubernetes",
	progress: ["namespace.created"],
	provisioned: ["deployment.created"],
	ready: "deployment.available",
	progressRefs: [["namespace", "name"], ["apiServerUrl"]],
	provisionedRefs: [["uid", "id"], ["namespace"]],
	provisionedId: "uid",
	readyId: "uid",
	normalizeCapability: "kubernetes.control-plane-signal-normalize",
	region: "in-cluster",
	host: "scheduled-workload",
	properties: ["apiServerUrl", "namespace"],
});

export const {
	normalize: normalizeKubernetesYardSignal,
	descriptor: kubernetesEventStoreFoldDescriptor,
} = kubernetesYardFold;
