import { expect, it } from "vitest";
import { runLiveFixture, scriptLoader, sqliteSetup } from "./live-fixture.js";

it.each([
	{
		kind: "web",
		external: false,
		unavailable: false,
		unknown: false,
		allow: false,
	},
	{
		kind: "ui",
		external: false,
		unavailable: false,
		unknown: false,
		allow: false,
	},
	{
		kind: "web",
		external: true,
		unavailable: false,
		unknown: false,
		allow: false,
	},
	{
		kind: "web",
		external: true,
		unavailable: true,
		unknown: false,
		allow: false,
	},
	{
		kind: "web",
		external: true,
		unavailable: false,
		unknown: true,
		allow: false,
	},
	{
		kind: "web",
		external: true,
		unavailable: false,
		unknown: true,
		allow: true,
	},
] as const)(
	"runs the Rivet $kind app with external=$external unavailable=$unavailable unknown=$unknown allow=$allow",
	{
		timeout: 100_000,
	},
	async ({ kind, external, unavailable, unknown, allow }) => {
		expect(
			await runLiveFixture({
				prefix: "hobo-rivet-bindle-",
				fixture: "./rivet-bindle-schedule-messaging-live.mjs",
				args: ["--import", scriptLoader, "--import", sqliteSetup],
				env: {
					TMPDIR: process.env.TMPDIR,
					HOBO_TEST_APP_KIND: kind,
					HOBO_TEST_EXTERNAL: external ? "1" : "0",
					HOBO_TEST_EXTERNAL_FAILURE: unavailable ? "1" : "0",
					HOBO_TEST_UNKNOWN_PRICING: unknown ? "1" : "0",
					HOBO_TEST_ALLOW_UNPRICED: allow ? "1" : "0",
				},
			}),
		).toContain(
			unknown && !allow
				? "rivet-bindle-unknown-pricing-denied-ok"
				: unavailable
					? "rivet-bindle-external-unavailable-ok"
					: "rivet-bindle-schedule-messaging-live-ok",
		);
	},
);
