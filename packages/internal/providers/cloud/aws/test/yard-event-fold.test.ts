import { describeYardEventFold } from "../../../../testing/conformance/test/yard-event-fold.js";
import {
	AWS_EVENT_STORE_RESOLVER_ID,
	awsEventStoreFoldDescriptor,
	normalizeAwsYardSignal,
} from "../src/yard-event-fold.js";

describeYardEventFold({
	id: "aws",
	resolverId: AWS_EVENT_STORE_RESOLVER_ID,
	normalize: normalizeAwsYardSignal,
	descriptor: awsEventStoreFoldDescriptor,
	progress: ["vpc.created", "ec2:CreateVpc"],
	provisioned: ["ecs.cluster.created", "ecs:CreateCluster"],
	provisionedKey: "clusterArn",
	readyKey: "clusterArn",
	defaultRegion: "us-east-1",
	readySignal: "ecs.cluster.ready",
});
