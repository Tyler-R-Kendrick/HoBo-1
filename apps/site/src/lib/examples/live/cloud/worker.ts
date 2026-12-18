import { parentPort, workerData } from "node:worker_threads";
import { deployCloudflare } from "./cloudflare.ts";
import type { CloudSource } from "./contract.ts";

if (!parentPort) throw new Error("This file runs in a worker thread.");
const input: CloudSource = workerData;
try {
	const result = await deployCloudflare(input);
	parentPort.postMessage({ result });
} catch (error) {
	parentPort.postMessage({
		error:
			error instanceof Error
				? error.message
				: "Cloudflare could not create this deployment.",
	});
}
