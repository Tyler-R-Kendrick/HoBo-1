import {
	describeDeclarations,
	describeOptions,
} from "../../../../testing/conformance/test/cloud-declarations.js";

import {
	EQUIVALENCE_CLASSES,
	equivalenceForPort,
	INITIAL_CAPABILITY_PORTS,
} from "../src/equivalence.js";
import { GCP_PROVIDER_TARGET, gcp } from "../src/options.js";
import {
	GCP_YARD_GENERATOR_CONNECTOR_ID,
	GCP_YARD_RUNTIME_ID,
	gcpDefaultResolverPins,
	gcpYardRuntimeRegistration,
} from "../src/yard-defaults.js";

const factories = [
	["cloudRun", gcp.with.cloudRun],
	["cloudSql", gcp.with.cloudSql],
	["gcs", gcp.with.gcs],
	["firestore", gcp.with.firestore],
	["pubsub", gcp.with.pubsub],
	["memorystore", gcp.with.memorystore],
] as const;

describeOptions("gcp", GCP_PROVIDER_TARGET, factories);
describeDeclarations({
	provider: "gcp",
	runtimeId: GCP_YARD_RUNTIME_ID,
	connectorId: GCP_YARD_GENERATOR_CONNECTOR_ID,
	registrationFor: gcpYardRuntimeRegistration,
	pins: gcpDefaultResolverPins,
	ports: INITIAL_CAPABILITY_PORTS,
	classesByPort: EQUIVALENCE_CLASSES,
	equivalenceForPort,
});
