import { type FiredTimer, parseScheduleId, SCHEDULER_PORT } from "@hobo/core";
import { describe, expect, it } from "vitest";
import { createRuntimeLocalQueueClock } from "../src/replay.js";
import { createLocalScheduler } from "../src/scheduler.js";

function fixture() {
	const runtime = createRuntimeLocalQueueClock({
		seed: "scheduler-exports-seed",
		startInstant: "2026-06-26T00:00:00.000Z",
	});
	const scheduler = createLocalScheduler(runtime.clock);
	const port = scheduler.providerExports()[SCHEDULER_PORT];
	if (!port) throw new Error("scheduler port unavailable");
	return { runtime, scheduler, port };
}

describe("scheduler provider outcomes", () => {
	it.each([
		{ scheduleId: "nightly", everyMs: 1000 },
		{ scheduleId: "nightly", every_ms: 1000 },
		{ scheduleId: "nightly", everyMs: 1000, every_ms: 1000, jitterMs: 0 },
	])("accepts a valid interval", async (input) => {
		const result = await fixture().port.every(input);
		expect(result).toMatchObject({
			tag: "ok",
			val: { scheduleId: "nightly", everyMs: 1000, deduped: false },
		});
	});
	it.each([
		null,
		[],
		"nightly",
		1000,
		{},
		{ scheduleId: 123, everyMs: 1000 },
		{ scheduleId: "", everyMs: 1000 },
		{ scheduleId: "a", everyMs: null },
		{ scheduleId: "a", everyMs: "1000" },
		{ scheduleId: "a", everyMs: 0 },
		{ scheduleId: "a", everyMs: 1000, every_ms: 5000 },
		{ scheduleId: "a", everyMs: 1000, startAtMs: "soon" },
		{ scheduleId: "a", everyMs: 1000, startAtMs: null },
		{ scheduleId: "a", everyMs: 1000, startAtMs: 500, start_at_ms: 600 },
		{ scheduleId: "a", everyMs: 1000, jitterMs: -1 },
	])("denies invalid input without scheduling", async (input) => {
		const { port, scheduler } = fixture();
		expect(await port.every(input)).toEqual({
			tag: "denied",
			val: "invalid-argument",
		});
		expect(scheduler.advance(10_000)).toEqual([]);
	});
	it.each([{ jitterMs: 50 }, { jitter_ms: 50 }])(
		"reports unsupported jitter",
		async (jitter) => {
			const { port, scheduler } = fixture();
			expect(
				await port.every({ scheduleId: "a", everyMs: 1000, ...jitter }),
			).toEqual({ tag: "denied", val: "unsupported" });
			expect(scheduler.advance(10_000)).toEqual([]);
		},
	);
	it("reports conflicting reuse without changing the original schedule", async () => {
		const { port, scheduler } = fixture();
		expect(await port.every({ scheduleId: "a", everyMs: 1000 })).toMatchObject({
			tag: "ok",
		});
		expect(await port.every({ scheduleId: "a", everyMs: 5000 })).toEqual({
			tag: "denied",
			val: "conflict",
		});
		expect(scheduler.advance(3000).map((fire) => fire.occurrence)).toEqual([
			1, 2, 3,
		]);
	});
	it("denies cron expressions explicitly", async () => {
		expect(
			await fixture().port.cron({ scheduleId: "nightly", expr: "0 3 * * *" }),
		).toEqual({
			tag: "denied",
			val: "unsupported",
		});
	});
	it("runs a registered handler when time advances", () => {
		const { scheduler } = fixture();
		const fires: FiredTimer[] = [];
		scheduler.registerJob(parseScheduleId("a"), { everyMs: 1000 }, (fire) =>
			fires.push(fire),
		);
		expect(scheduler.advance(3000)).toHaveLength(3);
		expect(fires.map((fire) => fire.occurrence)).toEqual([1, 2, 3]);
	});
});
