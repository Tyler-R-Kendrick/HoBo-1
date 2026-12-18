import { performance } from "node:perf_hooks";
import { parseIsoInstant, type SchedulerPort } from "@hobo/core";
import type { JobPort } from "@hobo/core/job";
import { expect, it, vi } from "vitest";

const attemptId = "attempt_1234567890123456";
const nextFireAt = parseIsoInstant("2026-06-26T00:00:05.000Z");
async function fixture(kind: "job" | "schedule") {
	const options = { maxInFlight: 1, timeoutMs: 1000, verify: () => true };
	if (kind === "job") {
		const { createJobWitHost } = await import("../src/job-wit-host.js");
		const dispatch = vi.fn<JobPort["submit"]>(async (request) => ({
			status: "accepted",
			attemptId: request.attemptId,
			receipt: "receipt",
		}));
		const host = createJobWitHost({ submit: dispatch }, options);
		return {
			dispatch,
			call: () => host.submit({ attemptId, payload: new Uint8Array([1]) }),
			unknown: { tag: "unknown", val: attemptId },
			success: { tag: "accepted", val: { attemptId, receipt: "receipt" } },
		};
	}
	const { createSchedulerWitHost } = await import(
		"../src/scheduler-wit-host.js"
	);
	const dispatch = vi.fn<SchedulerPort["every"]>(async (scheduleId, spec) => ({
		tag: "ok",
		val: { scheduleId, everyMs: spec.everyMs, nextFireAt, deduped: false },
	}));
	const host = createSchedulerWitHost({ every: dispatch }, options);
	return {
		dispatch,
		call: () => host.every({ scheduleId: "nightly", everyMs: 5000n }),
		unknown: { tag: "unknown", val: "nightly" },
		success: {
			tag: "ok",
			val: {
				scheduleId: "nightly",
				everyMs: 5000n,
				nextFireAt,
				deduped: false,
			},
		},
	};
}

it.each([
	["job", "throws"],
	["job", "fires"],
	["job", "fires then throws"],
	["schedule", "throws"],
	["schedule", "fires"],
	["schedule", "fires then throws"],
] as const)("does not dispatch %s when its timer %s", async (kind, mode) => {
	vi.resetModules();
	const timer = vi
		.spyOn(globalThis, "setTimeout")
		.mockImplementationOnce((callback) => {
			if (mode === "throws") throw new Error("timer unavailable");
			callback();
			if (mode === "fires then throws") throw new Error("timer unavailable");
			return 0 as never;
		});
	try {
		const test = await fixture(kind);
		expect(await test.call()).toEqual(test.unknown);
		expect(test.dispatch).not.toHaveBeenCalled();
		expect(await test.call()).toEqual(test.success);
	} finally {
		timer.mockRestore();
		vi.resetModules();
	}
});

it.each(["job", "schedule"] as const)(
	"does not dispatch %s when the deadline expires while arming",
	async (kind) => {
		vi.resetModules();
		let now = 0;
		const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
		const timer = vi
			.spyOn(globalThis, "setTimeout")
			.mockImplementationOnce(() => {
				now = 1000;
				return 0 as never;
			});
		try {
			const test = await fixture(kind);
			expect(await test.call()).toEqual(test.unknown);
			expect(test.dispatch).not.toHaveBeenCalled();
			expect(await test.call()).toEqual(test.success);
		} finally {
			timer.mockRestore();
			clock.mockRestore();
			vi.resetModules();
		}
	},
);

it.each(["job", "schedule"] as const)(
	"keeps a completed %s result when timer cancellation fails",
	async (kind) => {
		vi.resetModules();
		let fire: () => void = () => {
			throw new Error("timer missing");
		};
		const timer = vi.spyOn(globalThis, "setTimeout");
		timer.mockImplementationOnce((callback) => {
			fire = callback;
			return 0 as never;
		});
		const cancel = vi
			.spyOn(globalThis, "clearTimeout")
			.mockImplementation(() => {
				throw new Error("timer cancellation unavailable");
			});
		try {
			const test = await fixture(kind);
			const pending = test.call();
			await new Promise((resolve) => setImmediate(resolve));
			fire();
			expect(await pending).toEqual(test.success);
			cancel.mockRestore();
			timer.mockRestore();
			expect(await test.call()).toEqual(test.success);
		} finally {
			cancel.mockRestore();
			timer.mockRestore();
			vi.resetModules();
		}
	},
);
