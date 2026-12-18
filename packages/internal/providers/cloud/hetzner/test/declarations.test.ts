import {
	describeDeclarations,
	describeOptions,
} from "../../../../testing/conformance/test/cloud-declarations.js";

import {
	EQUIVALENCE_CLASSES,
	equivalenceForPort,
	INITIAL_CAPABILITY_PORTS,
} from "../src/equivalence.js";
import { HETZNER_PROVIDER_TARGET, hetzner } from "../src/options.js";
import {
	HETZNER_YARD_GENERATOR_CONNECTOR_ID,
	HETZNER_YARD_RUNTIME_ID,
	hetznerDefaultResolverPins,
	hetznerYardRuntimeRegistration,
} from "../src/yard-defaults.js";

const factories = [
	["cloudServer", hetzner.with.cloudServer],
	["loadBalancer", hetzner.with.loadBalancer],
	["objectStorage", hetzner.with.objectStorage],
	["volume", hetzner.with.volume],
] as const;

describeOptions("hetzner", HETZNER_PROVIDER_TARGET, factories);
describeDeclarations({
	provider: "hetzner",
	runtimeId: HETZNER_YARD_RUNTIME_ID,
	connectorId: HETZNER_YARD_GENERATOR_CONNECTOR_ID,
	registrationFor: hetznerYardRuntimeRegistration,
	pins: hetznerDefaultResolverPins,
	ports: INITIAL_CAPABILITY_PORTS,
	classesByPort: EQUIVALENCE_CLASSES,
	equivalenceForPort,
});
