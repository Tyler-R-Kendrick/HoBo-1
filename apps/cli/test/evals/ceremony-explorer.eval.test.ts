import { check, REACHES_FRONTIER } from "@hobo/ci";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";

import {
	BASE,
	expectedOutcome,
	explorerEnvironment,
	runSchedule,
	verdictsOf,
} from "./support/ceremony-explorer.js";

const environment = explorerEnvironment({
	stub: (name, value) => vi.stubEnv(name, value),
	unstub: () => vi.unstubAllEnvs(),
	env: process.env,
});

describe("EVAL ceremony explorer: every owner choice and provider fault, end to end", () => {
	it("the owner does everything right the first time", async () => {
		const run = await runSchedule(BASE, environment);
		process.stderr.write(`STORY ${run.story.join(" | ")}\n`);
		expect({ failed: verdictsOf(run), story: run.story }).toMatchObject({
			failed: [],
		});
		expect(run.blocked).toEqual([]);
		expect(run.story.at(-1)).toBe("cd: HOBO_OK");
		expect(check(REACHES_FRONTIER, run.events).holds).toBe(true);
	}, 120_000);

	it("stops after the owner explicitly denies Vercel approval", async () => {
		const run = await runSchedule({ ...BASE, denyVercel: 1 }, environment);
		expect(run.story.filter((entry) => entry.startsWith("cd:"))).toEqual([
			"cd: HOBO_CD_VERCEL_DEVICE_DENIED",
		]);
		expect(verdictsOf(run)).toEqual([]);
		expect(check(REACHES_FRONTIER, run.events).holds).toBe(false);
	}, 120_000);

	it("random deeper schedules (repeats, restarts), shrunk to the smallest failing one", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.record({
					declineSignInLink: fc.nat(2),
					declineForm: fc.nat(2),
					wrongPaste: fc.nat(2),
					infisicalFault: fc.constantFrom("none", "503", "expired"),
					declineVercelLink: fc.nat(2),
					denyVercel: fc.nat(2),
					restartAfterCapture: fc.boolean(),
				}),
				async (schedule) => {
					const run = await runSchedule(schedule, environment);
					expect(verdictsOf(run)).toEqual([]);
					expect(run.blocked).toEqual([]);
					expect(expectedOutcome(schedule, run)).toBe(true);
				},
			),
			{ numRuns: 25 },
		);
	}, 600_000);
});
