import {
	describeDeclarations,
	describeOptions,
} from "../../../../testing/conformance/test/cloud-declarations.js";

import {
	EQUIVALENCE_CLASSES,
	equivalenceForPort,
	INITIAL_CAPABILITY_PORTS,
} from "../src/equivalence.js";
import { AWS_PROVIDER_TARGET, aws } from "../src/options.js";
import {
	AWS_YARD_GENERATOR_CONNECTOR_ID,
	AWS_YARD_RUNTIME_ID,
	awsDefaultResolverPins,
	awsYardRuntimeRegistration,
} from "../src/yard-defaults.js";

const factories = [
	["fargate", aws.with.fargate],
	["rds", aws.with.rds],
	["s3", aws.with.s3],
	["dynamodb", aws.with.dynamodb],
	["sqs", aws.with.sqs],
	["elasticache", aws.with.elasticache],
] as const;

describeOptions("aws", AWS_PROVIDER_TARGET, factories);
describeDeclarations({
	provider: "aws",
	runtimeId: AWS_YARD_RUNTIME_ID,
	connectorId: AWS_YARD_GENERATOR_CONNECTOR_ID,
	registrationFor: awsYardRuntimeRegistration,
	pins: awsDefaultResolverPins,
	ports: INITIAL_CAPABILITY_PORTS,
	classesByPort: EQUIVALENCE_CLASSES,
	equivalenceForPort,
});
