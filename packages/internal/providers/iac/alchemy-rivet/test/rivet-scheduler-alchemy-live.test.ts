import { expect, it } from "vitest";
import {
	limitedThreads,
	runLiveFixture,
	scriptLoader,
} from "./live-fixture.js";

it("maps a HoBo schedule through Alchemy and runs it on a real Rivet engine", {
	timeout: 80_000,
}, async () => {
	expect(
		await runLiveFixture({
			prefix: "hobo-rivet-alchemy-scheduler-",
			fixture: "./rivet-scheduler-alchemy-live.mts",
			args: ["--import", scriptLoader],
			env: { ...limitedThreads },
			timeoutMs: 70_000,
		}),
	).toContain("rivet-alchemy-scheduler-live-ok");
});
