import { expect, it } from "vitest";
import { runLiveFixture, sourceLoader } from "./live-fixture.js";

it.each(["web", "ui"] as const)(
	"routes two Alchemy-mapped topics through a Rivet %s application",
	{
		timeout: 100_000,
	},
	async (kind) => {
		expect(
			await runLiveFixture({
				prefix: "hobo-rivet-bindle-",
				fixture: "./rivet-bindle-topic-live.mjs",
				args: ["--experimental-transform-types", "--import", sourceLoader],
				env: { HOBO_TEST_APP_KIND: kind },
			}),
		).toContain("rivet-bindle-topic-live-ok");
	},
);
