import { expect, it } from "vitest";
import {
	limitedNodeThreads,
	runLiveFixture,
	sourceLoader,
} from "./live-fixture.js";

it("runs the HTTP and queue actors in a real Rivet 3 registry", {
	timeout: 100_000,
}, async () => {
	expect(
		await runLiveFixture({
			prefix: "hobo-rivet-http-",
			fixture: "./rivet-http-queue-live.mts",
			args: ["--experimental-transform-types", "--import", sourceLoader],
			env: { ...limitedNodeThreads },
		}),
	).toContain("rivet-http-queue-live-ok");
});
