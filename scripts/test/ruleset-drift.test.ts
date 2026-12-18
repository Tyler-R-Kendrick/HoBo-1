import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { it } from "node:test";
import { drift, landing } from "../dev/ruleset-drift.mts";

const desired = landing(
	JSON.parse(readFileSync(".github/rulesets/main.json", "utf8")),
);

it("keeps stacks landable by ancestry: merge commits, no linear history", () => {
	assert.deepEqual(desired, {
		linearHistory: false,
		allowedMergeMethods: ["merge"],
		queueMergeMethod: "MERGE",
	});
});

it("names each setting that differs from the committed ruleset", () => {
	const squashOnly = landing({
		rules: [
			{ type: "required_linear_history" },
			{
				type: "pull_request",
				parameters: { allowed_merge_methods: ["squash"] },
			},
			{ type: "merge_queue", parameters: { merge_method: "SQUASH" } },
		],
	});
	assert.deepEqual(drift(desired, squashOnly, false), [
		"turn off Require linear history",
		"set the merge queue's merge method to MERGE (now SQUASH)",
		"allow only merge merges (now squash)",
		"turn on Allow merge commits in the repository settings",
	]);
	assert.deepEqual(drift(desired, desired, true), []);
});
