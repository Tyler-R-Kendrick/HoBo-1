import { expect, it } from "vitest";
import { runLiveFixture, sourceLoader } from "./live-fixture.js";

it("runs the Alchemy-selected document entrypoint in a standalone Rivet process", {
	timeout: 100_000,
}, async () => {
	expect(
		await runLiveFixture({
			prefix: "hobo-rivet-http-",
			fixture: "./rivet-document-live.mjs",
			args: ["--experimental-transform-types", "--import", sourceLoader],
		}),
	).toContain("rivet-document-live-ok");
});
