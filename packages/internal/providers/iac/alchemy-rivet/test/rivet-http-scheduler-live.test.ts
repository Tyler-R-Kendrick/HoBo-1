import { expect, it } from "vitest";
import {
	limitedThreads,
	runLiveFixture,
	scriptLoader,
} from "./live-fixture.js";

it("maps a web application and schedules through a real Rivet engine", {
	timeout: 80_000,
}, async () => {
	expect(
		await runLiveFixture({
			prefix: "hobo-rivet-alchemy-scheduler-",
			fixture: "./rivet-http-scheduler-live.mts",
			args: ["--experimental-wasm-stack-switching", "--import", scriptLoader],
			env: { ...limitedThreads },
			timeoutMs: 70_000,
		}),
	).toContain("rivet-alchemy-composed-scheduler-live-ok");
});
