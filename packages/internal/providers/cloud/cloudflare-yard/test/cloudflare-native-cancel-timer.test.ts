import { expect, it, vi } from "vitest";

it("does not lose a completed native result when timer cancellation throws", async () => {
	vi.resetModules();
	let fire: (() => void) | undefined;
	const timer = vi
		.spyOn(globalThis, "setTimeout")
		.mockImplementationOnce((callback) => {
			fire = callback;
			return 0 as never;
		});
	const cancel = vi
		.spyOn(globalThis, "clearTimeout")
		.mockImplementationOnce(() => {
			throw new Error("timer cancellation unavailable");
		});
	try {
		const { createCloudflareDeadline } = await import(
			"../src/cloudflare-native-await.js"
		);
		const timedOut = vi.fn();
		const deadline = createCloudflareDeadline(timedOut);
		const value = await deadline.run(async () => "completed");
		expect(value.value).toBe("completed");
		expect(() => deadline.close()).not.toThrow();
		fire?.();
		expect(timedOut).not.toHaveBeenCalled();
	} finally {
		timer.mockRestore();
		cancel.mockRestore();
		vi.resetModules();
	}
});
