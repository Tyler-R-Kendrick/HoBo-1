import { performance } from "node:perf_hooks";
import { onTestFinished, vi } from "vitest";

export function installBlockedMonotonicClock() {
	let now = performance.now();
	const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
	vi.resetModules();
	onTestFinished(() => {
		clock.mockRestore();
		vi.resetModules();
	});
	return (elapsedMs: number) => {
		now += elapsedMs;
	};
}
