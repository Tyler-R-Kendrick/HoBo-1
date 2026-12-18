import { expect, it } from "vitest";
import {
	limitedNodeThreads,
	runLiveFixture,
	sourceLoader,
} from "./live-fixture.js";

it("runs a combined HTTP and KV application in a real Rivet 3 registry", {
	timeout: 100_000,
}, async () => {
	expect(
		await runLiveFixture({
			prefix: "hobo-rivet-http-kv-live-",
			fixture: "./rivet-http-kv-live.mts",
			args: ["--experimental-transform-types", "--import", sourceLoader],
			env: { ...limitedNodeThreads },
		}),
	).toContain("rivet-http-kv-live-ok");
});
