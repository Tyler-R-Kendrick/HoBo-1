import {
	inspectDevice,
	placementBlocker,
} from "@hobo/cloud-browser-wasm/execution";
export async function runLinux(
	base: string,
	output: HTMLElement,
	report: (message: string) => void,
): Promise<string[]> {
	const blocker = placementBlocker("oci-arm64", await inspectDevice());
	if (blocker) throw new Error(blocker);
	return new Promise((resolve, reject) => {
		const worker = new Worker(base + "browser/linux.js", { type: "module" });
		const timer = setTimeout(
			() =>
				end("Linux took too long to start. Close other apps and try again."),
			60000,
		);
		function end(error?: string) {
			clearTimeout(timer);
			worker.terminate();
			if (error) reject(new Error(error));
		}
		worker.onerror = () =>
			end("Linux could not load. Refresh or choose a hosted runner.");
		worker.onmessage = ({ data }) => {
			if (data.error) return end(data.error);
			if (data.step) return report(data.step);
			end();
			output.textContent = data.result;
			const note = document.createElement("p");
			note.textContent =
				data.kernel +
				" · " +
				"BusyBox 1.37 · isolated container" +
				" · " +
				(data.time / 1000).toFixed(2) +
				" s from boot · Guest network off";
			output.append(note);
			resolve([
				"Finished on this device",
				"HoBo closed the container and released its memory.",
			]);
		};
		worker.postMessage("sandbox");
	});
}
