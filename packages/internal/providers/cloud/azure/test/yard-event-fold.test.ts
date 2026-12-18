import { describeYardEventFold } from "../../../../testing/conformance/test/yard-event-fold.js";
import {
	AZURE_EVENT_STORE_RESOLVER_ID,
	azureEventStoreFoldDescriptor,
	normalizeAzureYardSignal,
} from "../src/yard-event-fold.js";

describeYardEventFold({
	id: "azure",
	resolverId: AZURE_EVENT_STORE_RESOLVER_ID,
	normalize: normalizeAzureYardSignal,
	descriptor: azureEventStoreFoldDescriptor,
	progress: [
		"resourceGroup.created",
		"Microsoft.Resources/resourceGroups/write",
	],
	provisioned: [
		"managedEnvironment.created",
		"Microsoft.App/managedEnvironments/write",
	],
	provisionedKey: "environmentId",
	readyKey: "id",
	defaultRegion: "eastus2",
	readySignal: "managedEnvironment.ready",
});
