import { describeYardEventFold } from "../../../../testing/conformance/test/yard-event-fold.js";
import {
	HOSTINGER_EVENT_STORE_RESOLVER_ID,
	hostingerEventStoreFoldDescriptor,
	normalizeHostingerYardSignal,
} from "../src/yard-event-fold.js";

describeYardEventFold({
	id: "hostinger",
	resolverId: HOSTINGER_EVENT_STORE_RESOLVER_ID,
	normalize: normalizeHostingerYardSignal,
	descriptor: hostingerEventStoreFoldDescriptor,
	progress: ["dns.zone.created"],
	provisioned: ["vps.created"],
	provisionedKey: "virtualMachineId",
	readyKey: "virtualMachineId",
	defaultRegion: "phx",
	readySignal: "vps.running",
});
