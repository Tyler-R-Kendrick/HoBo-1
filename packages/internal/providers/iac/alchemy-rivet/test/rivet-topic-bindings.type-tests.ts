import {
	bindRivetDurableTopicBusSource,
	bindRivetDurableTopicSource,
	type RivetDurableTopicBusSource,
	type RivetDurableTopicSource,
} from "../src/index.js";

declare const log: RivetDurableTopicSource;
declare const bus: RivetDurableTopicBusSource;

bindRivetDurableTopicSource(log);
bindRivetDurableTopicBusSource(bus);

// @ts-expect-error
bindRivetDurableTopicSource({ ...log, binding: { ...log.binding } });
// @ts-expect-error
bindRivetDurableTopicBusSource({ ...bus, binding: { ...bus.binding } });
