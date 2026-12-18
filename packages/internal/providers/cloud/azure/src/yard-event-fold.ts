import {
	createYardEventFold,
	type NormalizedYardEvent,
	type YardSignal,
} from "@hobo/core/provider-mapping";
export const AZURE_EVENT_STORE_RESOLVER_ID =
	"azure.yard.event-store/v1" as const;
export type AzureProviderNativeSignal = YardSignal<"azure">;
export type AzureYardEvent = NormalizedYardEvent;
const azureYardFold = createYardEventFold({
	resolverId: AZURE_EVENT_STORE_RESOLVER_ID,
	providerId: "azure",
	label: "Azure",
	progress: [
		"resourceGroup.created",
		"Microsoft.Resources/resourceGroups/write",
	],
	provisioned: [
		"managedEnvironment.created",
		"Microsoft.App/managedEnvironments/write",
	],
	ready: "managedEnvironment.ready",
	progressRefs: [["resourceGroup", "name"], ["subscriptionRef"]],
	provisionedRefs: [["managedEnvironmentId", "id"], ["resourceGroup"]],
	provisionedId: "environmentId",
	readyId: "id",
	normalizeCapability: "azure.arm-signal-normalize",
	region: "eastus2",
	host: "managed-http-runtime",
	properties: ["subscriptionRef", "tenantRef", "resourceGroup"],
});

export const {
	normalize: normalizeAzureYardSignal,
	descriptor: azureEventStoreFoldDescriptor,
} = azureYardFold;
