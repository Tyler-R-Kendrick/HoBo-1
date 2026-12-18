import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { it } from "node:test";
import fc from "fast-check";
import { judgeRoutingSlip } from "../ci/runner-routing.mts";
import { RUNS, SEED } from "./support/routing-regressions.ts";

it("#1972: an expired routing slip never decides (the slip-expired fallback)", () => {
	const text = readFileSync(
		"packages/internal/providers/ci/gh-actions/data-models/fixtures/valid/routing-slip.json",
		"utf8",
	);
	const issued = Date.parse("2026-11-13T16:00:00.000Z");
	const labels = new Set([
		"hobo",
		"hobo-trunk",
		"hobo-local-host",
		"ubuntu-24.04",
	]);
	fc.assert(
		fc.property(fc.integer({ min: 0, max: 30 * 24 * 3600 * 1000 }), (after) => {
			const judgement = judgeRoutingSlip(text, {
				repository: "Hobo-Labs/HoBo",
				nowMs: issued + 600_000 + after,
				labels,
			});
			assert.equal(judgement.ok, false);
			if (!judgement.ok) assert.equal(judgement.why, "expired");
		}),
		{ seed: SEED + 11, numRuns: RUNS },
	);
});
