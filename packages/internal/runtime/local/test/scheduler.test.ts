import {
	type FiredTimer,
	parseScheduleId,
	SCHEDULER_PORT,
	ScheduleConflictError,
} from "@hobo/core";
import { describe, expect, it } from "vitest";

import { createCapabilityLinkTable } from "../src/capability/link-table.js";
import { createRuntimeLocalQueueClock } from "../src/replay.js";
import { createLocalScheduler } from "../src/scheduler.js";

function schedulerFixture() {
	const runtime = createRuntimeLocalQueueClock({
		seed: "scheduler-seed",
		startInstant: "2026-06-26T00:00:00.000Z",
	});
	return { runtime, scheduler: createLocalScheduler(runtime.clock) };
}

describe("runtime-local hobo:scheduler port", () => {
	it("serves and fires an interval job through the clock cron", () => {
		const { scheduler } = schedulerFixture();
		const fires: FiredTimer[] = [];

		const schedule = scheduler.registerJob(
			parseScheduleId("nightly"),
			{ everyMs: 1_000 },
			(fire) => fires.push(fire),
		);
		expect(schedule.deduped).toBe(false);

		const fired = scheduler.advance(3_000);

		expect(fired.map((fire) => fire.fireId)).toEqual([
			"cron:nightly:1",
			"cron:nightly:2",
			"cron:nightly:3",
		]);
		expect(fires.map((fire) => [fire.scheduleId, fire.occurrence])).toEqual([
			["nightly", 1],
			["nightly", 2],
			["nightly", 3],
		]);
	});

	it("every() is idempotent per schedule id (dedupes like clock cron)", async () => {
		const { scheduler } = schedulerFixture();
		const first = await scheduler.every(parseScheduleId("sync"), {
			everyMs: 500,
		});
		const second = await scheduler.every(parseScheduleId("sync"), {
			everyMs: 500,
		});

		expect(first).toMatchObject({
			tag: "ok",
			val: { scheduleId: "sync", deduped: false },
		});
		expect(second).toMatchObject({
			tag: "ok",
			val: { scheduleId: "sync", deduped: true },
		});
	});

	it("rejects a changed interval or start without replacing the existing job", async () => {
		const { scheduler, runtime } = schedulerFixture();
		const id = parseScheduleId("sync");
		const firstStart = runtime.clock.nowMs() + 500;
		const fires: FiredTimer[] = [];
		scheduler.registerJob(id, { everyMs: 500, startAtMs: firstStart }, (fire) =>
			fires.push(fire),
		);
		expect(await scheduler.every(id, { everyMs: 1000 })).toEqual({
			tag: "denied",
			val: "conflict",
		});
		expect(() =>
			scheduler.registerJob(
				id,
				{ everyMs: 500, startAtMs: firstStart + 1 },
				() => fires.splice(0),
			),
		).toThrow(ScheduleConflictError);
		scheduler.advance(500);
		expect(fires).toHaveLength(1);
	});

	it("reports an uncertain outcome when a provider fails after dispatch", async () => {
		const { runtime } = schedulerFixture();
		const clock = {
			...runtime.clock,
			cron(
				id: Parameters<typeof runtime.clock.cron>[0],
				spec: Parameters<typeof runtime.clock.cron>[1],
			) {
				runtime.clock.cron(id, spec);
				throw new Error("response lost");
			},
		};
		const id = parseScheduleId("uncertain");
		expect(
			await createLocalScheduler(clock).every(id, { everyMs: 1000 }),
		).toEqual({ tag: "unknown", val: id });
		expect(runtime.clock.advance(1000)).toHaveLength(1);
	});

	it("a scheduled bindle resource registers an interval job via the link table", async () => {
		const { runtime, scheduler } = schedulerFixture();
		const table = createCapabilityLinkTable({
			grants: [
				{
					componentId: "worker",
					importInterface: SCHEDULER_PORT,
					resource: "schedule:nightly",
					operations: ["every", "cron"],
				},
			],
		});
		table.registerComponent({ id: "worker", imports: [SCHEDULER_PORT] });
		table.registerProvider({
			id: "local-scheduler",
			exports: scheduler.providerExports(),
		});
		table.link({
			componentId: "worker",
			importInterface: SCHEDULER_PORT,
			providerId: "local-scheduler",
			exportInterface: SCHEDULER_PORT,
		});
		const handle = table.issueHandle({
			componentId: "worker",
			importInterface: SCHEDULER_PORT,
		});

		const registered = await table.callWithHandle(handle, "every", {
			scheduleId: "nightly",
			everyMs: 1_000,
		});
		expect(registered).toMatchObject({
			tag: "ok",
			val: { scheduleId: "nightly", deduped: false },
		});

		const fired = runtime.clock.advance(2_000);
		expect(fired.map((fire) => fire.fireId)).toEqual([
			"cron:nightly:1",
			"cron:nightly:2",
		]);

		await expect(
			table.callWithHandle(handle, "cron", { expr: "*/5 * * * *" }),
		).resolves.toEqual({ tag: "denied", val: "invalid-argument" });
		await expect(
			table.callWithHandle(handle, "cron", {
				scheduleId: "nightly",
				expr: "*/5 * * * *",
			}),
		).resolves.toEqual({ tag: "denied", val: "unsupported" });
	});
});
