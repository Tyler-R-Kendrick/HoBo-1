import {
	createYardEventFold,
	type NormalizedYardEvent,
	type YardSignal,
} from "@hobo/core/provider-mapping";
export const AWS_EVENT_STORE_RESOLVER_ID = "aws.yard.event-store/v1" as const;
export type AwsProviderNativeSignal = YardSignal<"aws">;
export type AwsYardEvent = NormalizedYardEvent;
const awsYardFold = createYardEventFold({
	resolverId: AWS_EVENT_STORE_RESOLVER_ID,
	providerId: "aws",
	label: "AWS",
	progress: ["vpc.created", "ec2:CreateVpc"],
	provisioned: ["ecs.cluster.created", "ecs:CreateCluster"],
	ready: "ecs.cluster.ready",
	progressRefs: [["vpcId", "id"], ["accountRef"]],
	provisionedRefs: [["clusterArn", "id"], ["vpcId"]],
	provisionedId: "clusterArn",
	readyId: "clusterArn",
	normalizeCapability: "aws.control-plane-signal-normalize",
	region: "us-east-1",
	host: "managed-http-runtime",
	properties: ["accountRef", "vpcId"],
});

export const {
	normalize: normalizeAwsYardSignal,
	descriptor: awsEventStoreFoldDescriptor,
} = awsYardFold;
