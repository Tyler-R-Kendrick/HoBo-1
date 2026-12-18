import { describe, expect, it } from "vitest";
import { parseJourneyReview } from "../../_generated/cue/data_models/parse.js";
import type { JourneyReview } from "../../_generated/cue/data_models/types.js";
import { publishEvidence, qualify } from "./journey.js";

const date = "2026-12-14";
const now = Date.parse(date);
const revision = "a".repeat(40);
const run = { unexpectedCharge: false, exposed: false, owned: 1, removed: 1 };
const pilot = Array.from({ length: 5 }, (_, newcomer) => ({
	safety: run,
	newcomer,
	coldStartMs: 100,
	decisions: 2,
	unaided: newcomer < 4,
}));
const review: JourneyReview = {
	journey: "publish",
	date,
	revision,
	environment: "isolated",
	proof: `https://github.com/Hobo-Labs/HoBo/blob/${revision}/docs/runbooks/pilot.md`,
	observed: "passed",
	negative: "blocked",
	run,
	pilot,
};
describe("journey release gate", () => {
	it("withholds missing, contradictory, unsafe, expired or unobserved evidence independently", () => {
		const files = {
			"../../evidence/publish.ref": revision,
			"../../evidence/publish.json": JSON.stringify(review),
			"../../evidence/export.ref": revision,
			"../../evidence/export.json": "{",
		};
		const expected = publishEvidence(files, now);
		expect(expected).toHaveLength(1);
		expect(expected[0]).toMatchObject({ completed: 4, attempts: 5 });
		expect(JSON.stringify(expected)).not.toContain("newcomer");
		expect(
			publishEvidence(
				{ ...files, "../../evidence/publish.ref": "b".repeat(40) },
				now,
			),
		).toEqual([]);
		expect(publishEvidence({}, now)).toEqual([]);
		for (const change of [
			{ journey: "publish" },
			{ revision: "b".repeat(40) },
			{ date: "2026-11-14" },
			{ date: "2026-12-15" },
			{ proof: "https://example.invalid" },
			{ environment: "fixture" },
			{ observed: "failed" },
			{ negative: "untested" },
			{ run: { ...run, exposed: true } },
			{ run: { ...run, removed: 0 } },
			{ run: { ...run, unexpectedCharge: true } },
			{ pilot: pilot.slice(0, 4) },
			{ pilot: [...pilot.slice(0, 4), pilot[0]] },
		] satisfies Partial<JourneyReview>[]) {
			const publication = JSON.stringify({
				...review,
				journey: "export",
				...change,
			});
			expect(
				publishEvidence(
					{ ...files, "../../evidence/export.json": publication },
					now,
				),
			).toEqual(expected);
		}
	});
	it("tests every cohort size through twenty and applies safety checks to unsuccessful attempts too", () => {
		for (let size = 1; size <= 20; size++) {
			for (let passed = 0; passed <= size; passed++) {
				for (let hazard = 0; hazard < 4; hazard++) {
					const attempts = Array.from({ length: size }, (_, newcomer) => ({
						newcomer,
						coldStartMs: 100,
						decisions: 2,
						unaided: newcomer < passed,
						safety: {
							...run,
							exposed: newcomer === size - 1 && hazard === 1,
							unexpectedCharge: newcomer === size - 1 && hazard === 2,
							removed: newcomer === size - 1 && hazard === 3 ? 0 : 1,
						},
					}));
					const actual = qualify(
						parseJourneyReview({ ...review, pilot: attempts }),
						revision,
						now,
					);
					const expected =
						size >= 5 && passed >= size - Math.floor(size / 5) && hazard === 0;
					if (Boolean(actual) !== expected)
						throw new Error(
							`unexpected decision ${passed}/${size}, hazard ${hazard}`,
						);
				}
			}
		}
	});
});
