import {
	describeDeclarations,
	describeOptions,
} from "../../../../testing/conformance/test/cloud-declarations.js";

import {
	EQUIVALENCE_CLASSES,
	equivalenceForPort,
	INITIAL_CAPABILITY_PORTS,
} from "../src/equivalence.js";
import { HOSTINGER_PROVIDER_TARGET, hostinger } from "../src/options.js";
import {
	HOSTINGER_YARD_GENERATOR_CONNECTOR_ID,
	HOSTINGER_YARD_RUNTIME_ID,
	hostingerDefaultResolverPins,
	hostingerYardRuntimeRegistration,
} from "../src/yard-defaults.js";

const factories = [
	["vps", hostinger.with.vps],
	["webHosting", hostinger.with.webHosting],
	["mysql", hostinger.with.mysql],
] as const;

describeOptions("hostinger", HOSTINGER_PROVIDER_TARGET, factories);
describeDeclarations({
	provider: "hostinger",
	runtimeId: HOSTINGER_YARD_RUNTIME_ID,
	connectorId: HOSTINGER_YARD_GENERATOR_CONNECTOR_ID,
	registrationFor: hostingerYardRuntimeRegistration,
	pins: hostingerDefaultResolverPins,
	ports: INITIAL_CAPABILITY_PORTS,
	classesByPort: EQUIVALENCE_CLASSES,
	equivalenceForPort,
});
