import { expect, it } from "vitest";
import { verifyComponentWorld } from "../scripts/roundtrip-component.js";

it("round trips the SDK world through an actual WebAssembly component", {
	timeout: 60_000,
}, async () => {
	const result = await verifyComponentWorld();
	expect(result.imports).toContain("hobo:job/job@0.1.0");
	expect(result.imports).toContain("hobo:notification/notification@0.1.0");
	expect(result.imports).toContain("hobo:scheduler/scheduler@0.1.0");
	expect(result.imports).toContain("hobo:durable-messaging/messaging@0.1.0");
	expect(result.imports).toContain("hobo:websocket/sockets@0.1.0");
	expect(result.exports).toEqual([]);
});
