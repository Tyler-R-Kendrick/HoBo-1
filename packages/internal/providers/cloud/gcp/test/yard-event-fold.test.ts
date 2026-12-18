import { describeYardEventFold } from "../../../../testing/conformance/test/yard-event-fold.js";
import {
	GCP_EVENT_STORE_RESOLVER_ID,
	gcpEventStoreFoldDescriptor,
	normalizeGcpYardSignal,
} from "../src/yard-event-fold.js";

describeYardEventFold({
	id: "gcp",
	resolverId: GCP_EVENT_STORE_RESOLVER_ID,
	normalize: normalizeGcpYardSignal,
	descriptor: gcpEventStoreFoldDescriptor,
	progress: ["network.created", "compute.networks.create"],
	provisioned: ["cloudRun.service.created", "run.services.create"],
	provisionedKey: "serviceName",
	readyKey: "serviceName",
	defaultRegion: "us-central1",
	readySignal: "cloudRun.ready",
});
