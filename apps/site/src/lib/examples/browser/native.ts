import {
	inspectDevice,
	placementBlocker,
} from "@hobo/cloud-browser-wasm/execution";
import { guideElement } from "../guide-element.js";
export function native(
	panel: HTMLElement,
	base: string,
	save: (data: number[]) => void,
) {
	const status = guideElement<HTMLElement>(panel, "[role=status]");
	const display = guideElement<HTMLElement>(panel, "[data-screen]");
	const canvas = guideElement(panel, "canvas");
	const context = canvas.getContext("2d");
	if (!context) throw new Error("This browser cannot draw the camp display.");
	const ctx = context;
	const buttons = panel.querySelectorAll<HTMLButtonElement>("[data-key]");
	status.dataset.note ??= status.textContent ?? "";
	const note = status.dataset.note;
	let worker: Worker | undefined;
	let timer: ReturnType<typeof setTimeout>;
	let cancelled = false;
	function stop(reason = note) {
		clearTimeout(timer);
		worker?.terminate();
		worker = undefined;
		display.inert = true;
		panel.setAttribute("aria-busy", "false");
		status.textContent = reason;
	}
	stop();
	panel.setAttribute("aria-busy", "true");
	function press(index: number) {
		worker?.postMessage("Digit" + index);
	}
	for (const el of buttons) el.onclick = () => press(Number(el.dataset.key));
	display.onkeydown = (e) => {
		if (["1", "2", "3"].includes(e.key) && !e.repeat) press(Number(e.key));
	};
	canvas.onclick = (e) => {
		const bounds = canvas.getBoundingClientRect();
		const x = ((e.clientX - bounds.left) * 320) / bounds.width;
		const y = ((e.clientY - bounds.top) * 150) / bounds.height;
		if (x > 185 && y > 10 && y < 118) press(1 + Math.floor((y - 10) / 36));
	};
	async function launch() {
		const failure = placementBlocker("native-arm64", await inspectDevice());
		if (cancelled) return;
		if (failure) return stop(failure);
		status.textContent = "Opening the camp checklist…";
		worker = new Worker(base + "browser/native.js", { type: "module" });
		timer = setTimeout(() => stop("The display took too long to open."), 30000);
		worker.onerror = () => stop("The native app could not start.");
		worker.onmessage = ({ data }) => {
			if (data.error) return stop(data.error);
			const image = new ImageData(new Uint8ClampedArray(data.pixels), 320, 150);
			ctx.putImageData(image, 0, 0);
			const mask = [0, 1, 2].reduce(
				(n, i) =>
					image.data[(128 * 320 + 201 + i * 35) * 4] === 0x36
						? n | (1 << i)
						: n,
				0,
			);
			save([mask]);
			if (!display.inert) return;
			clearTimeout(timer);
			display.inert = false;
			panel.setAttribute("aria-busy", "false");
			status.textContent = "Choose an item or press 1, 2 or 3.";
		};
	}
	void launch().catch(() => {
		if (!cancelled)
			stop("Could not open Linux. Close the preview and try again.");
	});
	return () => {
		cancelled = true;
		stop();
	};
}
