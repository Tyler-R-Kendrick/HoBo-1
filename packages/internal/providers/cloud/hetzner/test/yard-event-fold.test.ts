import { describeYardEventFold } from "../../../../testing/conformance/test/yard-event-fold.js";
import {
	HETZNER_EVENT_STORE_RESOLVER_ID,
	hetznerEventStoreFoldDescriptor,
	normalizeHetznerYardSignal,
} from "../src/yard-event-fold.js";

describeYardEventFold({
	id: "hetzner",
	resolverId: HETZNER_EVENT_STORE_RESOLVER_ID,
	normalize: normalizeHetznerYardSignal,
	descriptor: hetznerEventStoreFoldDescriptor,
	progress: ["network.created"],
	provisioned: ["server.created"],
	provisionedKey: "serverId",
	readyKey: "serverId",
	defaultRegion: "fsn1",
	readySignal: "server.running",
});
