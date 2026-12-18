import {
	describeDeclarations,
	describeOptions,
} from "../../../../testing/conformance/test/cloud-declarations.js";

import {
	EQUIVALENCE_CLASSES,
	equivalenceForPort,
	INITIAL_CAPABILITY_PORTS,
} from "../src/equivalence.js";
import { AZURE_PROVIDER_TARGET, azure } from "../src/options.js";
import {
	AZURE_YARD_GENERATOR_CONNECTOR_ID,
	AZURE_YARD_RUNTIME_ID,
	azureDefaultResolverPins,
	azureYardRuntimeRegistration,
} from "../src/yard-defaults.js";

const factories = [
	["containerApps", azure.with.containerApps],
	["postgres", azure.with.postgres],
	["blob", azure.with.blob],
	["cosmos", azure.with.cosmos],
	["serviceBus", azure.with.serviceBus],
	["redis", azure.with.redis],
] as const;

describeOptions("azure", AZURE_PROVIDER_TARGET, factories);
describeDeclarations({
	provider: "azure",
	runtimeId: AZURE_YARD_RUNTIME_ID,
	connectorId: AZURE_YARD_GENERATOR_CONNECTOR_ID,
	registrationFor: azureYardRuntimeRegistration,
	pins: azureDefaultResolverPins,
	ports: INITIAL_CAPABILITY_PORTS,
	classesByPort: EQUIVALENCE_CLASSES,
	equivalenceForPort,
});
