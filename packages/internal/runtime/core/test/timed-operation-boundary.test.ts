import { performance } from "node:perf_hooks";
import { expect, it, vi } from "vitest";
import { createTimedOperationBoundary } from "../src/timed-operation-boundary.js";

it("rejects non-finite, zero, and excessive bounds before scheduling work", () => {
	for (const [capacity, timeout] of [
		[0, 1],
		[1, 0],
		[10_001, 1],
		[1, 300_001],
		[Number.NaN, 1],
		[1, Infinity],
	] as const)
		expect(() => createTimedOperationBoundary(capacity, timeout)).toThrow(
			"Invalid timed operation limits",
		);
	expect(createTimedOperationBoundary(1, 1).occupied()).toBe(false);
});

it.each(["throws", "non-finite"] as const)(
	"returns unknown without dispatch when the clock %s",
	async (failure) => {
		const clock = vi.spyOn(performance, "now").mockImplementationOnce(() => {
			if (failure === "throws") throw new Error("clock unavailable");
			return Number.NaN;
		});
		try {
			const boundary = createTimedOperationBoundary(1, 5000);
			const dispatch = vi.fn(async () => "success");
			expect(await boundary.run("capacity", "unknown", dispatch)).toBe(
				"unknown",
			);
			expect(dispatch).not.toHaveBeenCalled();
			expect(boundary.occupied()).toBe(false);
			expect(await boundary.run("capacity", "unknown", dispatch)).toBe(
				"success",
			);
		} finally {
			clock.mockRestore();
		}
	},
);

it("reports unknown and releases capacity when the clock fails after dispatch", async () => {
	let fail = false;
	let release = () => {};
	const realNow = performance.now.bind(performance);
	const clock = vi.spyOn(performance, "now").mockImplementation(() => {
		if (fail) throw new Error("clock unavailable");
		return realNow();
	});
	try {
		const boundary = createTimedOperationBoundary(1, 5000);
		const dispatch = vi.fn(async () => {
			await new Promise<void>((resolve) => {
				release = resolve;
			});
			return "success";
		});
		const pending = boundary.run("capacity", "unknown", dispatch);
		await Promise.resolve();
		expect(dispatch).toHaveBeenCalledOnce();
		fail = true;
		release();
		expect(await pending).toBe("unknown");
		expect(boundary.occupied()).toBe(false);
		fail = false;
		expect(
			await boundary.run("capacity", "unknown", async () => "success"),
		).toBe("success");
	} finally {
		clock.mockRestore();
	}
});

it.each([2, 3] as const)(
	"does not dispatch when the clock fails at pre-dispatch read %i",
	async (failureRead) => {
		let reads = 0;
		const realNow = performance.now.bind(performance);
		const clock = vi.spyOn(performance, "now").mockImplementation(() => {
			reads++;
			if (reads === failureRead) throw new Error("clock unavailable");
			return realNow();
		});
		try {
			const boundary = createTimedOperationBoundary(1, 5000);
			const dispatch = vi.fn(async () => "success");
			expect(await boundary.run("capacity", "unknown", dispatch)).toBe(
				"unknown",
			);
			expect(dispatch).not.toHaveBeenCalled();
			expect(boundary.occupied()).toBe(false);
		} finally {
			clock.mockRestore();
		}
	},
);

it.each([2, 3] as const)(
	"does not dispatch when the clock moves backwards at read %i",
	async (failureRead) => {
		let reads = 0;
		const start = performance.now();
		const clock = vi.spyOn(performance, "now").mockImplementation(() => {
			reads++;
			return reads === failureRead ? start - 1 : start;
		});
		try {
			const boundary = createTimedOperationBoundary(1, 5000);
			const dispatch = vi.fn(async () => "success");
			expect(await boundary.run("capacity", "unknown", dispatch)).toBe(
				"unknown",
			);
			expect(dispatch).not.toHaveBeenCalled();
			expect(boundary.occupied()).toBe(false);
		} finally {
			clock.mockRestore();
		}
	},
);

it("reports unknown when the clock moves backwards after dispatch", async () => {
	const start = performance.now();
	let backwards = false;
	let release = () => {};
	const clock = vi
		.spyOn(performance, "now")
		.mockImplementation(() => (backwards ? start - 1 : start));
	try {
		const boundary = createTimedOperationBoundary(1, 5000);
		const pending = boundary.run("capacity", "unknown", async () => {
			await new Promise<void>((resolve) => {
				release = resolve;
			});
			return "success";
		});
		await Promise.resolve();
		backwards = true;
		expect(boundary.occupied()).toBe(true);
		expect(
			await boundary.run("capacity", "unknown", async () => "success"),
		).toBe("capacity");
		release();
		expect(await pending).toBe("unknown");
		expect(boundary.occupied()).toBe(false);
	} finally {
		clock.mockRestore();
	}
});
