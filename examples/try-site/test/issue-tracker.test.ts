import { expect, it } from "vitest";
import { runIssueTrackerFixture } from "../issue-tracker.js";

it("creates, lists, completes and reopens a persisted issue in the offline fixture", () => {
	const result = {
		execution: "local-sqlite",
		history: [
			[{ id: 1, subject: "Repair the drawer", status: "open" }],
			[{ id: 1, subject: "Repair the drawer", status: "done" }],
			[{ id: 1, subject: "Repair the drawer", status: "open" }],
		],
	};
	expect(runIssueTrackerFixture()).toEqual(result);
	expect(runIssueTrackerFixture()).toEqual(result);
});
