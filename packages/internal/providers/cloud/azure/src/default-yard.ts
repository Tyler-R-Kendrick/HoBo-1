import {
	type SlotCatalog,
	type YardBindingRow,
	yardBindingRows,
} from "@hobo/core/provider-mapping";

import { DEFAULT_REGIONS } from "./manifest.js";
import {
	aks,
	apiManagement,
	appService,
	blobStorage,
	containerApps,
	containerAppsService,
	cosmosDb,
	cosmosTable,
	functions,
	keyVault,
	managedDisk,
	postgresFlexible,
	redisCache,
	serviceBusQueue,
	serviceBusTopic,
	sqlDatabase,
	staticWebApps,
	storageQueue,
	virtualMachine,
} from "./slots.js";

export type AzureSlotCatalog = SlotCatalog;
export type AzureYardBindingRow = YardBindingRow;
export interface AzureYardSpec {
	readonly provider: "azure";
	readonly regions: readonly string[];
	readonly bindings: readonly AzureYardBindingRow[];
}

export interface AzureYardSpecOptions {
	readonly regions?: readonly string[];
}

export const AZURE_DEFAULT_BINDINGS: AzureSlotCatalog = Object.freeze({
	web: Object.freeze([staticWebApps(), appService(), containerApps(), aks()]),
	api: Object.freeze([apiManagement()]),
	service: Object.freeze([
		virtualMachine(),
		functions(),
		containerAppsService(),
	]),
	data: Object.freeze([postgresFlexible(), sqlDatabase(), cosmosDb()]),
	kv: Object.freeze([cosmosTable(), redisCache()]),
	bucket: Object.freeze([managedDisk(), blobStorage()]),
	queue: Object.freeze([storageQueue(), serviceBusQueue()]),
	topic: Object.freeze([serviceBusTopic()]),
	secretRef: Object.freeze([keyVault()]),
});

export function azureYardSpec(options?: AzureYardSpecOptions): AzureYardSpec {
	return Object.freeze({
		provider: "azure",
		regions: Object.freeze([...(options?.regions ?? DEFAULT_REGIONS)]),
		bindings: yardBindingRows(AZURE_DEFAULT_BINDINGS),
	});
}
