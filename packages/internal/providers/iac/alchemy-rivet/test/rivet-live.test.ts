import { expect, it } from "vitest";
import {
	limitedNodeThreads,
	runLiveFixture,
	sourceLoader,
} from "./live-fixture.js";

it("runs the bound application through a real Rivet 3 HTTP actor", {
	timeout: 100_000,
}, async () => {
	expect(
		await runLiveFixture({
			prefix: "hobo-rivet-http-",
			fixture: "./rivet-live.mjs",
			args: ["--experimental-transform-types", "--import", sourceLoader],
			env: { ...limitedNodeThreads },
		}),
	).toContain("rivet3-live-ok");
});
