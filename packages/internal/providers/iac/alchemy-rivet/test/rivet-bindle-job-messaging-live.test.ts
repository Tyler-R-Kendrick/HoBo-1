import { expect, it } from "vitest";
import { runLiveFixture, scriptLoader, sqliteSetup } from "./live-fixture.js";

it.each(["web", "ui"] as const)(
	"runs the budget-admitted Rivet %s app with a topic, queue and job",
	{
		timeout: 100_000,
	},
	async (kind) => {
		expect(
			await runLiveFixture({
				prefix: "hobo-rivet-bindle-",
				fixture: "./rivet-bindle-job-messaging-live.mjs",
				args: [
					"--experimental-wasm-stack-switching",
					"--import",
					scriptLoader,
					"--import",
					sqliteSetup,
				],
				env: {
					TMPDIR: process.env.TMPDIR,
					HOBO_TEST_APP_KIND: kind,
				},
			}),
		).toContain("rivet-bindle-job-messaging-live-ok");
	},
);
