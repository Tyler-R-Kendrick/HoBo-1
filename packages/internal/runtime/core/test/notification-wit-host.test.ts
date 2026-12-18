import { describe, expect, it, vi } from "vitest";
import {
	createNotificationWitHost,
	instantiateNotificationAsync,
	NOTIFICATION_WIT_INTERFACE,
} from "../src/notification-wit-host.js";

const request = () => ({
	attemptId: "attempt_1234567890123456",
	body: "hello",
});
const options = { maxInFlight: 1, timeoutMs: 20, verify: () => true };
const accepted = (attemptId: string) => ({
	status: "accepted" as const,
	attemptId,
	receipt: "receipt-1",
});

describe("notification component host", () => {
	it("routes valid requests and preserves the attempt and provider receipt", async () => {
		const send = vi.fn(async (input: ReturnType<typeof request>) =>
			accepted(input.attemptId),
		);
		const host = createNotificationWitHost(
			{ send },
			{ ...options, timeoutMs: 5_000 },
		);
		const input = request();
		Object.defineProperty(input, "subject", {
			value: undefined,
			enumerable: true,
		});
		const result = await host.send(input);
		expect(result).toEqual({
			tag: "accepted",
			val: { attemptId: request().attemptId, receipt: "receipt-1" },
		});
		expect(send).toHaveBeenCalledOnce();
		expect(send.mock.calls[0]?.[0]).toEqual(request());
	});
	it("rejects malformed requests and revoked authorization before dispatch", async () => {
		const send = vi.fn(async (input: ReturnType<typeof request>) =>
			accepted(input.attemptId),
		);
		const verify = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
		const host = createNotificationWitHost({ send }, { ...options, verify });
		expect(await host.send({ ...request(), attemptId: "bad" })).toEqual({
			tag: "rejected",
			val: "invalid-argument",
		});
		expect(await host.send(request())).toEqual({
			tag: "rejected",
			val: "unauthorized",
		});
		expect(send).not.toHaveBeenCalled();
	});
	it("reports unknown after a lost response, malformed receipt, or revocation during dispatch", async () => {
		for (const send of [
			async () => {
				throw new Error("lost");
			},
			async () => accepted("wrong_attempt_123456789"),
			async (input: ReturnType<typeof request>) => ({
				...accepted(input.attemptId),
				receipt: "",
			}),
			async (input: ReturnType<typeof request>) => ({
				...accepted(input.attemptId),
				receipt: "🌍".repeat(100),
			}),
			async (input: ReturnType<typeof request>) => ({
				...accepted(input.attemptId),
				receipt: "\ud800",
			}),
		]) {
			const host = createNotificationWitHost({ send }, options);
			expect(await host.send(request())).toEqual({
				tag: "unknown",
				val: request().attemptId,
			});
		}
		let finish!: () => void;
		const host = createNotificationWitHost(
			{
				send: async (input) => {
					await new Promise<void>((resolve) => {
						finish = resolve;
					});
					return accepted(input.attemptId);
				},
			},
			options,
		);
		const pending = host.send(request());
		await vi.waitFor(() => expect(finish).toBeDefined());
		host.revoke();
		finish();
		expect(await pending).toEqual({ tag: "unknown", val: request().attemptId });
	});
	it("retains capacity after a timeout until the provider settles", async () => {
		vi.useFakeTimers();
		try {
			let finish!: () => void;
			const host = createNotificationWitHost(
				{
					send: async (input) => {
						await new Promise<void>((resolve) => {
							finish = resolve;
						});
						return accepted(input.attemptId);
					},
				},
				options,
			);
			const pending = host.send(request());
			await Promise.resolve();
			expect(await host.send(request())).toEqual({
				tag: "rejected",
				val: "capacity",
			});
			await vi.advanceTimersByTimeAsync(20);
			expect(await pending).toEqual({
				tag: "unknown",
				val: request().attemptId,
			});
			expect(await host.send(request())).toEqual({
				tag: "rejected",
				val: "capacity",
			});
			finish();
			await vi.runAllTicks();
		} finally {
			vi.useRealTimers();
		}
	});
	it("quarantines asynchronous verifiers and never dispatches their requests", async () => {
		const verify = vi.fn().mockRejectedValue(new Error("bad verifier"));
		const send = vi.fn(async (input: ReturnType<typeof request>) =>
			accepted(input.attemptId),
		);
		const host = createNotificationWitHost({ send }, { ...options, verify });
		expect(await host.send(request())).toEqual({
			tag: "rejected",
			val: "unauthorized",
		});
		expect(await host.send(request())).toEqual({
			tag: "rejected",
			val: "unauthorized",
		});
		expect(verify).toHaveBeenCalledOnce();
		expect(send).not.toHaveBeenCalled();
	});

	it("denies a revocation re-entered from the verifier", async () => {
		const send = vi.fn(async (input: ReturnType<typeof request>) =>
			accepted(input.attemptId),
		);
		let host!: ReturnType<typeof createNotificationWitHost>;
		host = createNotificationWitHost(
			{ send },
			{
				...options,
				verify: () => {
					host.revoke();
					return true;
				},
			},
		);
		expect(await host.send(request())).toEqual({
			tag: "rejected",
			val: "unauthorized",
		});
		expect(send).not.toHaveBeenCalled();
	});
	it("denies a verifier that returns after the startup deadline", async () => {
		vi.stubGlobal("WebAssembly", { Suspending: () => {}, promising: () => {} });
		let clock = performance.now();
		const monotonic = vi
			.spyOn(performance, "now")
			.mockImplementation(() => clock);
		try {
			const send = vi.fn(async (input: ReturnType<typeof request>) =>
				accepted(input.attemptId),
			);
			const host = createNotificationWitHost(
				{ send },
				{
					...options,
					verify: () => {
						clock = Number.MAX_SAFE_INTEGER;
						return true;
					},
				},
			);
			const start = instantiateNotificationAsync(host, {
				component: {
					digest: `sha256:${"a".repeat(64)}`,
					imports: [NOTIFICATION_WIT_INTERFACE],
					instantiate: () => new Promise<string>(() => {}),
				},
				verify: () => true,
				timeoutMs: 30,
			});
			expect(await host.send(request())).toEqual({
				tag: "rejected",
				val: "unauthorized",
			});
			expect(send).not.toHaveBeenCalled();
			expect(await start).toEqual({ status: "unknown" });
		} finally {
			monotonic.mockRestore();
			vi.unstubAllGlobals();
		}
	});
	it("does not treat an attempt ID as a provider deduplication key", async () => {
		let deliveries = 0;
		const host = createNotificationWitHost(
			{
				send: async (input) => {
					deliveries++;
					return deliveries === 1
						? { status: "unknown", attemptId: input.attemptId }
						: accepted(input.attemptId);
				},
			},
			options,
		);
		expect(await host.send(request())).toEqual({
			tag: "unknown",
			val: request().attemptId,
		});
		expect((await host.send(request())).tag).toBe("accepted");
		expect(deliveries).toBe(2);
	});
});
