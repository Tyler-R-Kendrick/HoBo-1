import { describe, expect, it, vi } from "vitest";
import { createJobWitHost } from "../src/job-wit-host.js";

const request = () => ({
	attemptId: "attempt_1234567890123456",
	payload: new Uint8Array([1, 2]),
});
const options = { maxInFlight: 1, timeoutMs: 20, verify: () => true };
const accepted = (id: string) => ({
	status: "accepted" as const,
	attemptId: id,
	receipt: "receipt-1",
});

describe("job component host", () => {
	it("copies input and translates accepted and rejected outcomes", async () => {
		const submit = vi.fn(async (input: ReturnType<typeof request>) =>
			accepted(input.attemptId),
		);
		const host = createJobWitHost({ submit }, options);
		const input = request();
		expect(await host.submit(input)).toEqual({
			tag: "accepted",
			val: { attemptId: input.attemptId, receipt: "receipt-1" },
		});
		expect(submit.mock.calls[0]?.[0].payload).not.toBe(input.payload);
		const rejected = createJobWitHost(
			{ submit: async () => ({ status: "rejected", code: "capacity" }) },
			options,
		);
		expect(await rejected.submit(input)).toEqual({
			tag: "rejected",
			val: "capacity",
		});
	});
	it("rejects invalid input and unauthorized dispatch", async () => {
		const submit = vi.fn(async (input: ReturnType<typeof request>) =>
			accepted(input.attemptId),
		);
		const host = createJobWitHost({ submit }, options);
		expect(await host.submit({ ...request(), attemptId: "bad" })).toEqual({
			tag: "rejected",
			val: "invalid-argument",
		});
		expect(
			await host.submit({ ...request(), payload: new Uint8Array(4097) }),
		).toEqual({ tag: "rejected", val: "invalid-argument" });
		const denied = createJobWitHost(
			{ submit },
			{
				...options,
				verify: vi.fn().mockRejectedValue(new Error("unavailable")),
			},
		);
		expect(await denied.submit(request())).toEqual({
			tag: "rejected",
			val: "unauthorized",
		});
		expect(submit).not.toHaveBeenCalled();
	});
	it("rejects authorization withdrawn before dispatch without submitting", async () => {
		const verify = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
		const submit = vi.fn(async (input: ReturnType<typeof request>) =>
			accepted(input.attemptId),
		);
		const host = createJobWitHost({ submit }, { ...options, verify });
		expect(await host.submit(request())).toEqual({
			tag: "rejected",
			val: "unauthorized",
		});
		expect(submit).not.toHaveBeenCalled();
	});
	it("reports uncertainty on provider failure, inconsistent results, or payload mutation", async () => {
		const input = request();
		for (const submit of [
			async () => {
				throw new Error("lost response");
			},
			async () => accepted("wrong-attempt-id"),
			async (value: ReturnType<typeof request>) => ({
				...accepted(value.attemptId),
				receipt: "\ud800",
			}),
			async (value: ReturnType<typeof request>) => {
				value.payload[0] = 3;
				return accepted(value.attemptId);
			},
		]) {
			const host = createJobWitHost({ submit }, options);
			expect(await host.submit(input)).toEqual({
				tag: "unknown",
				val: input.attemptId,
			});
		}
	});
	it("holds capacity until a timed-out operation settles", async () => {
		vi.useFakeTimers();
		try {
			let finish: (() => void) | undefined;
			const host = createJobWitHost(
				{
					submit: async (input) => {
						await new Promise<void>((resolve) => {
							finish = resolve;
						});
						return accepted(input.attemptId);
					},
				},
				options,
			);
			const first = host.submit(request());
			await Promise.resolve();
			expect(await host.submit(request())).toEqual({
				tag: "rejected",
				val: "capacity",
			});
			await vi.advanceTimersByTimeAsync(20);
			expect(await first).toEqual({ tag: "unknown", val: request().attemptId });
			expect(await host.submit(request())).toEqual({
				tag: "rejected",
				val: "capacity",
			});
			finish?.();
			await vi.runAllTicks();
		} finally {
			vi.useRealTimers();
		}
	});
	it("does not disclose an accepted outcome after revocation", async () => {
		let finish: (() => void) | undefined;
		const host = createJobWitHost(
			{
				submit: async (input) => {
					await new Promise<void>((resolve) => {
						finish = resolve;
					});
					return accepted(input.attemptId);
				},
			},
			options,
		);
		const first = host.submit(request());
		await Promise.resolve();
		host.revoke();
		finish?.();
		expect(await first).toEqual({ tag: "unknown", val: request().attemptId });
		expect(await host.submit(request())).toEqual({
			tag: "rejected",
			val: "unauthorized",
		});
	});
	it("rejects a replaced provider method before dispatch", async () => {
		const submit = vi.fn(async (input: ReturnType<typeof request>) =>
			accepted(input.attemptId),
		);
		const port = { submit };
		const host = createJobWitHost(port, options);
		port.submit = vi.fn(async (input) => accepted(input.attemptId));
		expect(await host.submit(request())).toEqual({
			tag: "rejected",
			val: "unauthorized",
		});
		expect(submit).not.toHaveBeenCalled();
		expect(port.submit).not.toHaveBeenCalled();
	});
	it("quarantines asynchronous verification instead of spawning unbounded decisions", async () => {
		const verify = vi.fn().mockRejectedValue(new Error("unavailable"));
		const submit = vi.fn(async (input: ReturnType<typeof request>) =>
			accepted(input.attemptId),
		);
		const host = createJobWitHost({ submit }, { ...options, verify });
		expect(await host.submit(request())).toEqual({
			tag: "rejected",
			val: "unauthorized",
		});
		expect(await host.submit(request())).toEqual({
			tag: "rejected",
			val: "unauthorized",
		});
		expect(verify).toHaveBeenCalledOnce();
		expect(submit).not.toHaveBeenCalled();
	});
});
