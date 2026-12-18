import {
	inspectDevice,
	placementBlocker,
} from "@hobo/cloud-browser-wasm/execution";
import { browserWitRuntimeAvailable } from "../runtime/browser-station.js";

interface Support {
	opfs?: boolean;
	cache?: boolean;
	simd?: boolean;
}
async function checkWorker(base: string) {
	return new Promise<Support | undefined>((resolve) => {
		const worker = new Worker(base + "browser/probe.js", { type: "module" });
		function done(data?: Support) {
			clearTimeout(timeout);
			worker.terminate();
			resolve(data);
		}
		const timeout = setTimeout(() => done(), 4000);
		worker.onerror = () => done();
		worker.onmessage = ({ data }) => done(data);
	}).catch(() => undefined);
}
export async function availableExamples(base: string) {
	const device = await inspectDevice();
	const [wit, support] = await Promise.all([
		device.wasm &&
			"randomUUID" in crypto &&
			browserWitRuntimeAvailable(base + "runtime"),
		device.worker ? checkWorker(base) : undefined,
	]);
	const worker = !!support && device.worker;
	const storage =
		!!support?.opfs &&
		device.opfs &&
		!!(await navigator.storage?.getDirectory?.().catch(() => undefined));
	const capabilities = { ...device, worker, opfs: storage };
	const result = new Set<string>();
	if (wit) {
		result.add("todo");
		result.add("hello");
	}
	if (worker && "BroadcastChannel" in globalThis && crypto.subtle)
		result.add("ci");
	if (!placementBlocker("oci-arm64", capabilities) && crypto.subtle)
		result.add("sandbox");
	if (device.wasm && support?.simd) {
		result.add("gateway");
		if (wit && storage) result.add("agent");
	}
	if (
		!placementBlocker("workerd", capabilities) &&
		crypto.subtle &&
		support?.cache &&
		"DecompressionStream" in globalThis
	)
		result.add("workerd");
	if (
		!placementBlocker("native-arm64", capabilities) &&
		crypto.subtle &&
		document.createElement("canvas").getContext("2d")
	)
		result.add("native");
	return { result, storage };
}
