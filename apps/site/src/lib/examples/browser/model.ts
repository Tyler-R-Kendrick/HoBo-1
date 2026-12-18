import {
	inspectDevice,
	placementBlocker,
} from "@hobo/cloud-browser-wasm/execution";
export type Chat = { role: "user" | "assistant"; content: string };
export async function infer(
	base: string,
	messages: Chat[],
	report: (line: string) => void,
	signal?: AbortSignal,
	workerURL = base + "browser/model.js",
	items?: string[],
) {
	if (!messages.at(-1)?.content.trim()) throw new Error("Enter a question.");
	const info = await inspectDevice();
	const blocker = placementBlocker("component", info);
	if (blocker || !info.worker)
		throw new Error(blocker ?? "Enable browser workers to use a local model.");
	signal?.throwIfAborted();
	return new Promise<string>((resolve, reject) => {
		const worker = new Worker(workerURL, { type: "module" });
		const cancel = () => stop("Stopped.");
		const timeout = setTimeout(
			() =>
				stop("The model took too long. Check your connection and try again."),
			240000,
		);
		function stop(error?: string) {
			clearTimeout(timeout);
			signal?.removeEventListener("abort", cancel);
			worker.terminate();
			if (error) reject(new Error(error));
		}
		signal?.addEventListener("abort", cancel);
		report("Loading SmolLM2 on this device…");
		worker.onerror = () => stop("The model worker could not start.");
		worker.onmessage = ({ data }) => {
			if (data.error)
				return stop(
					"Could not load SmolLM2. Check access to Hugging Face and jsDelivr, or choose a cloud model.",
				);
			if (data.answer) {
				stop();
				resolve(data.answer);
			} else
				report(
					data.progress < 100
						? "Loading model · " + data.progress + "%"
						: "Generating on this device…",
				);
		};
		worker.postMessage({ messages, items });
	});
}
