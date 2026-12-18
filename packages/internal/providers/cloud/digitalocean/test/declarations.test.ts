import {
	describeDeclarations,
	describeOptions,
} from "../../../../testing/conformance/test/cloud-declarations.js";

import {
	EQUIVALENCE_CLASSES,
	equivalenceForPort,
	INITIAL_CAPABILITY_PORTS,
} from "../src/equivalence.js";
import { DIGITALOCEAN_PROVIDER_TARGET, digitalocean } from "../src/options.js";
import {
	DIGITALOCEAN_YARD_GENERATOR_CONNECTOR_ID,
	DIGITALOCEAN_YARD_RUNTIME_ID,
	digitaloceanDefaultResolverPins,
	digitaloceanYardRuntimeRegistration,
} from "../src/yard-defaults.js";

const factories = Object.entries(digitalocean.with);
describeOptions("digitalocean", DIGITALOCEAN_PROVIDER_TARGET, factories);
describeDeclarations({
	provider: "digitalocean",
	runtimeId: DIGITALOCEAN_YARD_RUNTIME_ID,
	connectorId: DIGITALOCEAN_YARD_GENERATOR_CONNECTOR_ID,
	registrationFor: digitaloceanYardRuntimeRegistration,
	pins: digitaloceanDefaultResolverPins,
	ports: INITIAL_CAPABILITY_PORTS,
	classesByPort: EQUIVALENCE_CLASSES,
	equivalenceForPort,
});
