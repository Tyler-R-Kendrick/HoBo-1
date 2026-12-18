import { describeYardEventFold } from "../../../../testing/conformance/test/yard-event-fold.js";
import {
	DIGITALOCEAN_EVENT_STORE_RESOLVER_ID,
	digitaloceanEventStoreFoldDescriptor,
	normalizeDigitalOceanYardSignal,
} from "../src/yard-event-fold.js";

describeYardEventFold({
	id: "digitalocean",
	resolverId: DIGITALOCEAN_EVENT_STORE_RESOLVER_ID,
	normalize: normalizeDigitalOceanYardSignal,
	descriptor: digitaloceanEventStoreFoldDescriptor,
	progress: ["vpc.created"],
	provisioned: ["app.created"],
	provisionedKey: "appId",
	readyKey: "appId",
	defaultRegion: "nyc3",
	readySignal: "app.active",
});
