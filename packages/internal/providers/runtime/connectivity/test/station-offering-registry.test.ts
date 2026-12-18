import assert from "node:assert/strict";
import { createStationOfferingRegistry } from "@hobo/stations";
import { test } from "vitest";
import {
	CLOUDFLARE_TRAFFIC_ROUTING_PROFILE,
	SIMPLE_TRAFFIC_ROUTING_PROFILE,
} from "../src/traffic-routing/profiles.js";

test("traffic-routing profiles negotiate through the same registry unchanged", () => {
	const registry = createStationOfferingRegistry({ stationId: "station:prod" });
	registry.register("traffic-routing", CLOUDFLARE_TRAFFIC_ROUTING_PROFILE);
	registry.register("traffic-routing", SIMPLE_TRAFFIC_ROUTING_PROFILE);

	const resolved = registry.resolve("traffic-routing", {
		features: ["lb.weighted", "lb.health"],
		negotiation: "require",
	});
	assert.equal(resolved.kind, "resolved");
	if (resolved.kind !== "resolved") return;
	assert.equal(resolved.provider, "cloudflare");

	assert.deepEqual(registry.resourceClasses(), ["traffic-routing"]);
});
