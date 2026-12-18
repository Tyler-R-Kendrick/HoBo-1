export type BrowserArtifact =
	| "component"
	| "actor"
	| "linux-arm64"
	| "oci-arm64"
	| "workerd"
	| "native-arm64"
	| "webgpu"
	| "android"
	| "macos";
export interface DeviceCapabilities {
	wasm: boolean;
	worker: boolean;
	opfs: boolean;
	jspi: boolean;
	shared: boolean;
	gpu: boolean;
	appleDesktop: boolean;
	memoryGiB?: number;
	freeBytes?: number;
}
export async function inspectDevice(): Promise<DeviceCapabilities> {
	const engine = globalThis.WebAssembly;
	const storage = navigator.storage;
	const quota = await storage?.estimate?.().catch(() => undefined);
	const memory =
		"deviceMemory" in navigator ? Number(navigator.deviceMemory) : 0;
	const free =
		quota?.quota === undefined ? undefined : quota.quota - (quota.usage ?? 0);
	const result: DeviceCapabilities = {
		wasm: !!engine,
		worker: "Worker" in globalThis,
		jspi: !!engine && "Suspending" in engine && "promising" in engine,
		opfs: !!storage?.getDirectory && "FileSystemFileHandle" in globalThis,
		shared: globalThis.crossOriginIsolated && "SharedArrayBuffer" in globalThis,
		gpu: "gpu" in navigator,
		appleDesktop:
			/Mac/.test(navigator.platform) && navigator.maxTouchPoints < 2,
	};
	if (memory > 0) result.memoryGiB = memory;
	if (free !== undefined) result.freeBytes = free;
	return result;
}

export function placementBlocker(
	artifact: BrowserArtifact,
	d: DeviceCapabilities,
) {
	if (!d.wasm) return "This browser needs WebAssembly.";
	if (artifact === "component") return;
	if (!d.worker) return "This task needs browser workers.";
	if (artifact === "actor")
		return d.opfs
			? undefined
			: "Storage is unavailable. Use a temporary session.";
	if (artifact === "webgpu")
		return d.gpu
			? undefined
			: "Use a browser with WebGPU, or choose a hosted model.";
	if (artifact === "macos" && (!d.appleDesktop || !d.gpu))
		return "Open this on an eligible Mac with WebGPU.";
	if (artifact !== "macos" && !d.jspi)
		return "Update your browser to run Linux here, or choose a cloud.";
	if ((artifact === "android" || artifact === "workerd") && !d.opfs)
		return "Enable site storage for this virtual disk.";
	if (artifact === "android" && (d.memoryGiB ?? 4) < 4)
		return "Use a device with at least 4 GB of memory.";
	const minimum =
		artifact === "android"
			? 1_250_000_000
			: artifact === "workerd"
				? 250_000_000
				: 0;
	if (d.freeBytes !== undefined && d.freeBytes < minimum)
		return "Free some browser storage before starting this task.";
}
