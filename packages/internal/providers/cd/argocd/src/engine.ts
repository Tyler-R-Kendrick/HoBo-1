import type { ClusterSyncPort } from "@hobo/cd-core";
import {
	type CdEngineRegistration,
	clusterSyncRegistration,
} from "@hobo/cd-core/compose";

export function cdArgocdEngineRegistration(
	name: string,
	port: ClusterSyncPort,
): CdEngineRegistration {
	return clusterSyncRegistration(name, port);
}
