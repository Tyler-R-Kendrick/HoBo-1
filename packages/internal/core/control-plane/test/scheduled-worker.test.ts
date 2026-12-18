import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSqlite } from "@hobo/core/sqlite";
import { describe, expect, it, vi } from "vitest";
import { workerScheduleFixture as station } from "./support/worker-schedule.js";

describe("daily delivery", () => {
	it("honors skipped and repeated wall times, coalesces downtime and deduplicates simultaneous delivery", async () => {
		const spring = station("2026-03-08T05:00Z", "02:30");
		const autumn = station("2026-11-01T04:00Z");
		try {
			expect(spring.task.view().next).toBe(Date.parse("2026-03-09T06:30Z"));
			expect(autumn.task.view().next).toBe(Date.parse("2026-11-01T05:30Z"));
			expect(() => autumn.reopen("web")).toThrow("private");
			autumn.advance(90);
			await Promise.all([
				autumn.task.tick(async () => autumn.save),
				autumn.reopen().tick(async () => autumn.save),
			]);
			autumn.advance(60);
			await autumn.task.tick(async () => autumn.save);
			expect(autumn.count()).toBe(1);
			autumn.advance(4 * 1440);
			const last = await autumn.reopen().tick(async () => autumn.save);
			expect(autumn.count()).toBe(2);
			expect(last).toMatchObject({
				day: "2026-11-05",
				identity: "runner",
				state: "completed",
				pending: false,
			});
			expect(autumn.scheduled.size).toBeGreaterThan(2);
		} finally {
			spring.db.close();
			autumn.db.close();
		}
	});
	it("rolls back failed writes, bounds retries and redacts exceptions", async () => {
		const s = station("2026-11-01T05:29Z");
		try {
			const broken = async () => () => {
				s.save();
				throw new Error("canary");
			};
			for (let i = 0; i < 4; i++) {
				s.advance(1);
				await s.task.tick(broken);
			}
			expect(s.task.view()).toMatchObject({
				failure: "worker failed",
				attempt: 3,
				state: "failed",
				action: "review worker",
			});
			expect(JSON.stringify(s.task.view())).not.toContain("canary");
			expect(s.count()).toBe(0);
		} finally {
			s.db.close();
		}
	});
	it("rejects late outcomes and cancels overlaps without any pending runs", async () => {
		const s = station("2026-11-01T05:29Z");
		try {
			s.advance(1);
			const expired = await s.task.tick(async () => {
				s.advance(1);
				return s.save;
			});
			expect(expired.failure).toBe("timed out");
			s.advance(1);
			let notify: () => void;
			const started = new Promise<void>((resolve) => {
				notify = resolve;
			});
			const running = s.task.tick(async (_, signal) => {
				notify();
				await new Promise<void>((resolve) =>
					signal.addEventListener("abort", () => resolve()),
				);
				return s.save;
			});
			await started;
			expect((await s.reopen().tick(async () => s.save)).state).toBe("running");
			expect(s.reopen().stop()).toMatchObject({ pending: false, next: null });
			await running;
			expect(s.reopen().view().state).toBe("stopped");
			expect(s.messages.size).toBe(0);
			expect(s.count()).toBe(0);
		} finally {
			s.db.close();
		}
	});
});

it("cancels a missed occurrence without losing its successor or reusing an obsolete cancel request", async () => {
	const s = station("2026-11-01T05:29Z");
	try {
		s.advance(1);
		const retry = await s.task.tick(async () => {
			throw new Error("failed");
		});
		const state = s.task.cancel(retry.day);
		expect(state).toMatchObject({
			pending: false,
			last: { day: retry.day, state: "cancelled" },
		});
		s.advance(1500);
		const next = await s.task.tick(async () => s.save);
		expect(s.task.cancel(retry.day)).toEqual(next);
		expect(next.last?.state).toBe("completed");
		expect(s.count()).toBe(1);
	} finally {
		s.db.close();
	}
});

it("rearms an invisible lease after a crash and drains it when cancelled or stopped from a new handle", async () => {
	for (const outcome of ["cancel", "stop", "complete"]) {
		const s = station("2026-11-01T05:29Z");
		try {
			s.advance(1);
			s.interrupt();
			await expect(s.task.tick(async () => s.save)).rejects.toThrow("crash");
			expect(s.messages.size).toBe(1);
			const recovering = s.reopen();
			const wait = await recovering.tick(async () => s.save);
			expect(wait.next).toBe(Date.parse("2026-11-01T05:31Z"));
			expect(
				[...s.scheduled].some((timer) => timer.endsWith(String(wait.next))),
			).toBe(true);
			if (outcome === "cancel") recovering.cancel(wait.day);
			if (outcome === "stop") recovering.stop();
			expect(s.messages.size).toBe(1);
			s.advance(1);
			const result = await s.reopen().tick(async () => s.save);
			expect(result.pending).toBe(false);
			expect(s.messages.size).toBe(0);
			expect(s.count()).toBe(outcome === "complete" ? 1 : 0);
		} finally {
			s.db.close();
		}
	}
});

it("observes cancellation from an independent SQLite connection before timeout", async () => {
	const dir = mkdtempSync(join(tmpdir(), "hobo-release-worker-"));
	const file = join(dir, "worker.sqlite");
	const run = station("2026-11-01T05:29Z", "01:30", file);
	const remote = openSqlite(file);
	try {
		vi.useFakeTimers();
		run.advance(1);
		let signalReady: (signal: AbortSignal) => void;
		const started = new Promise<AbortSignal>((resolve) => {
			signalReady = resolve;
		});
		const result = run.task.tick(async (_, signal) => {
			signalReady(signal);
			await new Promise<void>((resolve) =>
				signal.addEventListener("abort", () => resolve()),
			);
			return run.save;
		});
		const signal = await started;
		const owner = run.reopen("worker", remote);
		expect(owner.cancel(owner.view().day).state).toBe("cancelled");
		expect(signal.aborted).toBe(false);
		await vi.advanceTimersByTimeAsync(201);
		expect(signal.aborted).toBe(true);
		expect((await result).state).toBe("cancelled");
		expect(run.count()).toBe(0);
		expect(run.messages.size).toBe(0);
	} finally {
		vi.useRealTimers();
		remote.close();
		run.db.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
