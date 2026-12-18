import { onTestFinished, vi } from "vitest";

export function useDeadlineClockForFreshImports() {
	vi.resetModules();
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
	onTestFinished(() => {
		vi.useRealTimers();
		vi.resetModules();
	});
}
