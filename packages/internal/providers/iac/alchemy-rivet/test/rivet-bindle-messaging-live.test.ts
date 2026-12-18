import { expect, it } from "vitest";
import { runLiveFixture, sourceLoader, sqliteSetup } from "./live-fixture.js";

it.each([
	["web", false],
	["ui", false],
	["web", true],
	["ui", true],
] as const)(
	"runs the budget-admitted Rivet %s app (topicless: %s)",
	{
		timeout: 100_000,
	},
	async (kind, topicless) => {
		expect(
			await runLiveFixture({
				prefix: "hobo-rivet-bindle-",
				fixture: "./rivet-bindle-messaging-live.mjs",
				args: [
					"--experimental-transform-types",
					"--import",
					sourceLoader,
					"--import",
					sqliteSetup,
				],
				env: {
					TMPDIR: process.env.TMPDIR,
					HOBO_TEST_APP_KIND: kind,
					HOBO_TEST_TOPICLESS: topicless ? "1" : "0",
				},
			}),
		).toContain("rivet-bindle-messaging-budget-live-ok");
	},
);
