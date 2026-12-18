import { expect, it } from "vitest";
import {
	limitedNodeThreads,
	runLiveFixture,
	sourceLoader,
} from "./live-fixture.js";

it("runs bounded async byte storage in a real Rivet 3 actor", {
	timeout: 100_000,
}, async () => {
	expect(
		await runLiveFixture({
			prefix: "hobo-rivet-kv-live-",
			fixture: "./rivet-kv-live.mjs",
			args: ["--experimental-transform-types", "--import", sourceLoader],
			env: { ...limitedNodeThreads },
		}),
	).toContain("rivet-kv-live-ok");
});
