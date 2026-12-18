import {
	parseIsoInstant,
	parseScheduleId,
	type SchedulerPort,
} from "@hobo/core";
import { describe, expect, it, vi } from "vitest";
import { createSchedulerWitHost } from "../src/scheduler-wit-host.js";

const id = parseScheduleId("nightly");
const nextFireAt = parseIsoInstant("2026-06-26T00:00:05.000Z");
const options = { maxInFlight: 1, timeoutMs: 20, verify: () => true };
function accepted(): SchedulerPort {
	return {
		async every(scheduleId, spec) {
			return {
				tag: "ok",
				val: { scheduleId, everyMs: spec.everyMs, nextFireAt, deduped: false },
			};
		},
	};
}

describe("scheduler component host", () => {
	it("converts bounded WIT input and the provider result", async () => {
		const every = vi.fn(accepted().every);
		const host = createSchedulerWitHost({ every }, options);
		expect(await host.every({ scheduleId: id, everyMs: 5000n })).toEqual({
			tag: "ok",
			val: { scheduleId: id, everyMs: 5000n, nextFireAt, deduped: false },
		});
		expect(every).toHaveBeenCalledWith(id, { everyMs: 5000 });
	});
	it.each([
		{ scheduleId: "", everyMs: 1n },
		{ scheduleId: "x".repeat(257), everyMs: 1n },
		{ scheduleId: "x", everyMs: 0n },
		{ scheduleId: "x", everyMs: -1n },
		{ scheduleId: "x", everyMs: BigInt(Number.MAX_SAFE_INTEGER) + 1n },
		{
			scheduleId: "x",
			everyMs: 1n,
			startAtMs: BigInt(Number.MAX_SAFE_INTEGER) + 1n,
		},
	])("denies out-of-bounds input before dispatch", async (request) => {
		const every = vi.fn(accepted().every);
		const host = createSchedulerWitHost({ every }, options);
		expect(await host.every(request)).toEqual({
			tag: "denied",
			val: "invalid-argument",
		});
		expect(every).not.toHaveBeenCalled();
	});
	it("denies jitter and cron explicitly", async () => {
		const host = createSchedulerWitHost(accepted(), options);
		expect(
			await host.every({ scheduleId: id, everyMs: 5000n, jitterMs: 1n }),
		).toEqual({ tag: "denied", val: "unsupported" });
		expect(await host.cron({ scheduleId: id, expr: "* * * * *" })).toEqual({
			tag: "denied",
			val: "unsupported",
		});
		host.revoke();
		expect(await host.cron({ scheduleId: id, expr: "* * * * *" })).toEqual({
			tag: "denied",
			val: "unavailable",
		});
	});
	it("dispatches an identified cron expression and verifies its receipt", async () => {
		const cron = vi.fn(
			async (scheduleId: typeof id, spec: { readonly expression: string }) => ({
				tag: "ok" as const,
				val: {
					scheduleId,
					expression: spec.expression,
					nextFireAt,
					deduped: false,
				},
			}),
		);
		const host = createSchedulerWitHost({ ...accepted(), cron }, options);
		expect(await host.cron({ scheduleId: id, expr: "*/5 * * * *" })).toEqual({
			tag: "ok",
			val: { scheduleId: id, expr: "*/5 * * * *", nextFireAt, deduped: false },
		});
		expect(cron).toHaveBeenCalledWith(id, { expression: "*/5 * * * *" });
	});
	it.each(["", "* * * *", "*\n* * * *", "*  * * * *", "1".repeat(129)])(
		"denies malformed or unbounded cron expressions before dispatch",
		async (expr) => {
			const cron = vi.fn(async () => ({
				tag: "denied" as const,
				val: "unsupported" as const,
			}));
			const host = createSchedulerWitHost({ ...accepted(), cron }, options);
			expect(await host.cron({ scheduleId: id, expr })).toEqual({
				tag: "denied",
				val: "invalid-argument",
			});
			expect(cron).not.toHaveBeenCalled();
		},
	);
	it("does not disclose a different cron schedule as success", async () => {
		const host = createSchedulerWitHost(
			{
				...accepted(),
				async cron(scheduleId) {
					return {
						tag: "ok",
						val: {
							scheduleId,
							expression: "0 * * * *",
							nextFireAt,
							deduped: false,
						},
					};
				},
			},
			options,
		);
		expect(await host.cron({ scheduleId: id, expr: "*/5 * * * *" })).toEqual({
			tag: "unknown",
			val: id,
		});
	});
	it("keeps the shared slot occupied when a cron registration times out", async () => {
		vi.useFakeTimers();
		try {
			let finish: (() => void) | undefined;
			const host = createSchedulerWitHost(
				{
					...accepted(),
					async cron() {
						await new Promise<void>((resolve) => {
							finish = resolve;
						});
						return { tag: "denied", val: "unavailable" };
					},
				},
				options,
			);
			const first = host.cron({ scheduleId: id, expr: "0 0 * * MON" });
			await Promise.resolve();
			await vi.advanceTimersByTimeAsync(20);
			expect(await first).toEqual({ tag: "unknown", val: id });
			expect(await host.every({ scheduleId: id, everyMs: 5000n })).toEqual({
				tag: "denied",
				val: "unavailable",
			});
			finish?.();
			await vi.runAllTicks();
		} finally {
			vi.useRealTimers();
		}
	});
	it("returns unknown when cron authorization is revoked after dispatch", async () => {
		let finish: (() => void) | undefined;
		const host = createSchedulerWitHost(
			{
				...accepted(),
				async cron(scheduleId, spec) {
					await new Promise<void>((resolve) => {
						finish = resolve;
					});
					return {
						tag: "ok",
						val: {
							scheduleId,
							expression: spec.expression,
							nextFireAt,
							deduped: false,
						},
					};
				},
			},
			{ ...options, timeoutMs: 1000 },
		);
		const pending = host.cron({ scheduleId: id, expr: "0 0 * * MON" });
		await Promise.resolve();
		host.revoke();
		finish?.();
		expect(await pending).toEqual({ tag: "unknown", val: id });
	});
	it("denies a withdrawn grant before dispatch", async () => {
		const every = vi.fn(accepted().every);
		const verify = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
		const host = createSchedulerWitHost({ every }, { ...options, verify });
		expect(await host.every({ scheduleId: id, everyMs: 5000n })).toEqual({
			tag: "denied",
			val: "unavailable",
		});
		expect(every).not.toHaveBeenCalled();
	});
	it("treats exceptions and inconsistent provider results as uncertain", async () => {
		const failing = createSchedulerWitHost(
			{
				async every() {
					throw new Error("lost response");
				},
			},
			options,
		);
		expect(await failing.every({ scheduleId: id, everyMs: 5000n })).toEqual({
			tag: "unknown",
			val: id,
		});
		const incorrect = createSchedulerWitHost(
			{
				async every() {
					return {
						tag: "ok",
						val: { scheduleId: id, everyMs: 9000, nextFireAt, deduped: false },
					};
				},
			},
			options,
		);
		expect(await incorrect.every({ scheduleId: id, everyMs: 5000n })).toEqual({
			tag: "unknown",
			val: id,
		});
	});
	it("bounds in-flight work and keeps the slot occupied after timeout", async () => {
		vi.useFakeTimers();
		try {
			let finish: (() => void) | undefined;
			const mutable = { ...options };
			const host = createSchedulerWitHost(
				{
					every: async () => {
						await new Promise<void>((resolve) => {
							finish = resolve;
						});
						return { tag: "denied", val: "conflict" };
					},
				},
				mutable,
			);
			mutable.maxInFlight = 1000;
			mutable.timeoutMs = 100_000;
			const first = host.every({ scheduleId: id, everyMs: 5000n });
			await Promise.resolve();
			expect(await host.every({ scheduleId: id, everyMs: 5000n })).toEqual({
				tag: "denied",
				val: "unavailable",
			});
			await vi.advanceTimersByTimeAsync(20);
			expect(await first).toEqual({ tag: "unknown", val: id });
			expect(await host.every({ scheduleId: id, everyMs: 5000n })).toEqual({
				tag: "denied",
				val: "unavailable",
			});
			finish?.();
			await vi.runAllTicks();
		} finally {
			vi.useRealTimers();
		}
	});

	it("captures authorization when the host is created", async () => {
		const mutable = { maxInFlight: 1, timeoutMs: 20, verify: () => false };
		const every = vi.fn(accepted().every);
		const host = createSchedulerWitHost({ every }, mutable);
		mutable.verify = () => true;
		mutable.maxInFlight = 1000;
		mutable.timeoutMs = 100_000;
		expect(await host.every({ scheduleId: id, everyMs: 5000n })).toEqual({
			tag: "denied",
			val: "unavailable",
		});
		expect(every).not.toHaveBeenCalled();
	});

	it("denies an asynchronous authorization result before dispatch", async () => {
		const every = vi.fn(accepted().every);
		const host = createSchedulerWitHost(
			{ every },
			{
				...options,
				verify: vi.fn().mockRejectedValue(new Error("unavailable")),
			},
		);
		expect(await host.every({ scheduleId: id, everyMs: 5000n })).toEqual({
			tag: "denied",
			val: "unavailable",
		});
		expect(await host.every({ scheduleId: id, everyMs: 5000n })).toEqual({
			tag: "denied",
			val: "unavailable",
		});
		expect(every).not.toHaveBeenCalled();
	});
	it("does not disclose a result after authorization is revoked", async () => {
		let finish: (() => void) | undefined;
		const host = createSchedulerWitHost(
			{
				every: async () => {
					await new Promise<void>((resolve) => {
						finish = resolve;
					});
					return { tag: "denied", val: "conflict" };
				},
			},
			options,
		);
		const pending = host.every({ scheduleId: id, everyMs: 5000n });
		await Promise.resolve();
		host.revoke();
		finish?.();
		expect(await pending).toEqual({ tag: "unknown", val: id });
		expect(await host.every({ scheduleId: id, everyMs: 5000n })).toEqual({
			tag: "denied",
			val: "unavailable",
		});
	});
});
