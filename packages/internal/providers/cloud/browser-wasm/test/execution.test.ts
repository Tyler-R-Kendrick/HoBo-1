import { expect, it } from "vitest";
import { type DeviceCapabilities, placementBlocker } from "../src/execution.js";

const device: DeviceCapabilities = {
	worker: true,
	wasm: true,
	jspi: true,
	opfs: true,
	gpu: true,
	shared: false,
	appleDesktop: false,
};
it("keeps lighter examples available when a guest cannot run", () => {
	const limited = { ...device, jspi: false, opfs: false, gpu: false };
	expect(placementBlocker("component", limited)).toBeUndefined();
	for (const kind of [
		"workerd",
		"linux-arm64",
		"native-arm64",
		"oci-arm64",
		"webgpu",
		"actor",
		"android",
	] as const)
		expect(placementBlocker(kind, limited)).toBeTruthy();
	expect(placementBlocker("workerd", { ...device, freeBytes: 30000 })).toMatch(
		/storage/,
	);
	expect(placementBlocker("android", { ...device, memoryGiB: 2 })).toMatch(
		/memory/,
	);
	expect(placementBlocker("macos", device)).toMatch(/Mac/);
	expect(placementBlocker("native-arm64", device)).toBeUndefined();
	expect(placementBlocker("workerd", device)).toBeUndefined();
});
