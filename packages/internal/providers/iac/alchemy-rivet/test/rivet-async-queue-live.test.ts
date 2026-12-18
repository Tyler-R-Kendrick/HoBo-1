import { expect, it } from "vitest";
import {
	limitedNodeThreads,
	runLiveFixture,
	sourceLoader,
} from "./live-fixture.js";

it("plans a real Alchemy PoolHost and runs its queue entrypoint in a standalone Rivet process", {
	timeout: 100_000,
}, async () => {
	expect(
		await runLiveFixture({
			prefix: "hobo-rivet-http-",
			fixture: "./rivet-async-queue-live.mjs",
			args: ["--experimental-transform-types", "--import", sourceLoader],
			env: { ...limitedNodeThreads },
		}),
	).toContain("rivet-queue-live-ok");
});
