import { describe, expect, it } from "vitest";
import { summarizeFirstUse } from "../src/first-use.js";

const review = { kind: "review-confirmed", elapsedMs: 0 } as const;
const ready = { kind: "server-ready", elapsedMs: 100 } as const;
const complete = [
	review,
	ready,
	ready,
	{ kind: "owner-accessed", elapsedMs: 160 },
	{ kind: "model-connected", elapsedMs: 175 },
	{ kind: "first-reply", elapsedMs: 200 },
] as const;
const actions = { terminalCommands: 0, configurationEdits: 1 };

describe("Nod pilot first use", () => {
	it("counts reviewed attempts and deduplicates success across retries", () => {
		const summary = summarizeFirstUse(
			true,
			[
				[],
				[review, { kind: "failed", elapsedMs: 40 }],
				[review, ready],
				[review, { kind: "cancelled", elapsedMs: 30 }],
				complete,
				complete,
			],
			actions,
		);
		expect(summary).toEqual({
			attempts: 4,
			completed: 1,
			abandoned: 2,
			failed: 1,
			timings: [
				{
					deploymentMs: 100,
					ownerWaitMs: 60,
					modelSetupMs: 15,
					firstReplyWaitMs: 25,
					totalMs: 200,
				},
			],
			zeroTerminalCommands: true,
			zeroConfigurationEdits: false,
		});
	});

	it("omits opt-outs and rejects unexpected fields or order", () => {
		const event = { ...review, prompt: "fixture" };
		expect(summarizeFirstUse(false, [[event]], actions)).toBeUndefined();
		expect(() => summarizeFirstUse(true, [[event]], actions)).toThrow();
		expect(() => summarizeFirstUse(true, [[ready]], actions)).toThrow();
		expect(() =>
			summarizeFirstUse(
				true,
				[[review, ready, { ...ready, elapsedMs: 99 }]],
				actions,
			),
		).toThrow();
	});
});
