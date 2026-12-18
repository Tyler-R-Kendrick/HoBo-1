import {
	type SlotCatalog,
	type YardBindingRow,
	yardBindingRows,
} from "@hobo/core/provider-mapping";

import { DEFAULT_REGIONS } from "./manifest.js";
import {
	apiGateway,
	appEngine,
	cloudFunctions,
	cloudRun,
	cloudRunJob,
	cloudSqlMysql,
	cloudSqlPostgres,
	cloudStorage,
	cloudStorageSite,
	cloudTasks,
	computeEngineInstance,
	firestore,
	memorystoreRedis,
	persistentDisk,
	pubsub,
	secretManager,
} from "./slots.js";

export type GcpSlotCatalog = SlotCatalog;
export type GcpYardBindingRow = YardBindingRow;
export interface GcpYardSpec {
	readonly provider: "gcp";
	readonly regions: readonly string[];
	readonly bindings: readonly GcpYardBindingRow[];
}

export interface GcpYardSpecOptions {
	readonly regions?: readonly string[];
}

export const GCP_DEFAULT_BINDINGS: GcpSlotCatalog = Object.freeze({
	web: Object.freeze([cloudRun(), appEngine(), cloudStorageSite()]),
	api: Object.freeze([apiGateway()]),
	service: Object.freeze([
		computeEngineInstance(),
		cloudFunctions(),
		cloudRunJob(),
	]),
	data: Object.freeze([cloudSqlPostgres(), cloudSqlMysql(), firestore()]),
	kv: Object.freeze([memorystoreRedis()]),
	bucket: Object.freeze([persistentDisk(), cloudStorage()]),
	queue: Object.freeze([cloudTasks()]),
	topic: Object.freeze([pubsub()]),
	secretRef: Object.freeze([secretManager()]),
});

export function gcpYardSpec(options?: GcpYardSpecOptions): GcpYardSpec {
	return Object.freeze({
		provider: "gcp",
		regions: Object.freeze([...(options?.regions ?? DEFAULT_REGIONS)]),
		bindings: yardBindingRows(GCP_DEFAULT_BINDINGS),
	});
}
