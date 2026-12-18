import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import fc from "fast-check";
import {
	observeQueue,
	parseRouteArgs,
	routeSettings,
} from "../ci/route-runner.mts";
import { readRunnerRouting } from "../ci/runner-routing.mts";

const config = readFileSync(
	new URL("../../.hobo/ci.json", import.meta.url),
	"utf8",
);
const limits = routeSettings(readRunnerRouting(config)).limits;

describe("routing modes and queue read failures", () => {
	it("rejects unsupported routing modes rather than interpreting them as auto", () => {
		fc.assert(
			fc.property(
				fc.oneof(
					fc.constant("boat"),
					fc
						.string({ minLength: 1, maxLength: 30 })
						.filter(
							(s) => !["auto", "fleet", "local", "github"].includes(s.trim()),
						),
				),
				(mode) => assert.throws(() => parseRouteArgs(["--route", mode])),
			),
			{ numRuns: 100 },
		);
	});

	it("does not discard an unreadable jobs page used as capacity evidence", async () => {
		await fc.assert(
			fc.asyncProperty(fc.integer({ min: 1, max: 1000000 }), async (runId) => {
				await assert.rejects(
					observeQueue({
						read: async (path) => {
							if (path.includes(`/runs/${runId}/jobs`))
								throw new Error("jobs unavailable");
							return { workflow_runs: [] };
						},
						repository: "acme/app",
						ownRunId: runId,
						labels: ["hobo"],
						limits,
						nowMs: Date.parse("2026-11-13T16:01:00.000Z"),
						includeOwnRun: true,
					}),
					/jobs unavailable/u,
				);
			}),
			{ numRuns: 60 },
		);
	});
});
