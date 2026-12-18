import { expect, it } from "vitest";
import {
	limitedThreads,
	runLiveFixture,
	scriptLoader,
} from "./live-fixture.js";

it("maps a web application and job submission through a real Rivet engine", {
	timeout: 80_000,
}, async () => {
	expect(
		await runLiveFixture({
			prefix: "hobo-rivet-alchemy-job-",
			fixture: "./rivet-http-job-live.mts",
			args: ["--import", scriptLoader],
			env: { ...limitedThreads },
			timeoutMs: 70_000,
		}),
	).toContain("rivet-alchemy-composed-job-live-ok");
});
