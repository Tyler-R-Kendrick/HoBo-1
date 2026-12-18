import { type GcpYardSpecOptions, gcpYardSpec } from "@hobo/cloud-gcp";
import type { Yard as ParsedYard } from "@hobo/yards/catalog";

import {
	type ComposedYardOptions,
	composeYard,
	regionOption,
} from "./compose.js";

export {
	type ApiGatewayOptions,
	type AppEngineOptions,
	apiGateway,
	appEngine,
	CLOUD_FUNCTIONS_GENERATIONS,
	CLOUD_RUN_INGRESS,
	CLOUD_STORAGE_CLASSES,
	type CloudFunctionsGeneration,
	type CloudFunctionsOptions,
	type CloudRunIngress,
	type CloudRunJobOptions,
	type CloudRunOptions,
	type CloudSqlMysqlOptions,
	type CloudSqlPostgresOptions,
	type CloudStorageClass,
	type CloudStorageOptions,
	type CloudStorageSiteOptions,
	type CloudTasksOptions,
	type ComputeEngineInstanceOptions,
	cloudFunctions,
	cloudRun,
	cloudRunJob,
	cloudSqlMysql,
	cloudSqlPostgres,
	cloudStorage,
	cloudStorageSite,
	cloudTasks,
	computeEngineInstance,
	FIRESTORE_MODES,
	type FirestoreMode,
	type FirestoreOptions,
	firestore,
	MEMORYSTORE_TIERS,
	type MemorystoreRedisOptions,
	type MemorystoreTier,
	memorystoreRedis,
	type PersistentDiskOptions,
	type PubsubOptions,
	persistentDisk,
	pubsub,
	SECRET_MANAGER_REPLICATION,
	type SecretManagerOptions,
	type SecretManagerReplication,
	secretManager,
} from "@hobo/cloud-gcp";

export const PROVIDER_ID = "gcp";

export const DEFAULT_GCP_YARD_NAME = "gcp";

export interface GcpYardOptions
	extends ComposedYardOptions,
		GcpYardSpecOptions {}

export function Catalog(options: GcpYardOptions = {}): ParsedYard {
	return composeYard(
		DEFAULT_GCP_YARD_NAME,
		gcpYardSpec(regionOption(options.regions)),
		options,
	);
}
