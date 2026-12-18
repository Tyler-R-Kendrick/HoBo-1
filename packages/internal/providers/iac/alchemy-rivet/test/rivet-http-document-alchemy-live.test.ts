import { expect, it } from "vitest";
import { runLiveFixture, sourceLoader } from "./live-fixture.js";

it("runs the Alchemy-selected HTTP application and document in a standalone Rivet process", {
	timeout: 100_000,
}, async () => {
	expect(
		await runLiveFixture({
			prefix: "hobo-rivet-http-",
			fixture: "./rivet-http-document-alchemy-live.mjs",
			args: ["--experimental-transform-types", "--import", sourceLoader],
		}),
	).toContain("rivet-http-document-alchemy-live-ok");
});
