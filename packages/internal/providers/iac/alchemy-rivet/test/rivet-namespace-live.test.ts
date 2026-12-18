import { expect, it } from "vitest";
import { runLiveFixture, sourceLoader, sqliteSetup } from "./live-fixture.js";

it("routes and budgets Alchemy project namespaces on a local Rivet engine", {
	timeout: 100_000,
}, async () => {
	expect(
		await runLiveFixture({
			prefix: "hobo-rivet-namespace-",
			fixture: "./rivet-namespace-live.mjs",
			args: [
				"--experimental-transform-types",
				"--import",
				sourceLoader,
				"--import",
				sqliteSetup,
			],
		}),
	).toContain("rivet-namespace-live-ok");
});
