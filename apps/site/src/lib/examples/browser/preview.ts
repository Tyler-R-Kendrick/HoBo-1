import {
	inspectDevice,
	placementBlocker,
} from "@hobo/cloud-browser-wasm/execution";
import { guideElement } from "../guide-element.js";
import { native } from "./native.js";
import { planner } from "./planner.js";

export function openPreview(
	panel: HTMLElement,
	base: string,
	save: (data: number[]) => void,
) {
	if (panel.dataset.app === "agent") return planner(panel, base);
	if (panel.dataset.app === "native") return native(panel, base, save);
	const stop = new AbortController();
	const status = guideElement<HTMLElement>(panel, "[role=status]");
	status.dataset.initial ??= status.textContent ?? "";
	const initial = status.dataset.initial;
	let worker: Worker | undefined;
	const board = guideElement<HTMLElement>(panel, ".booking");
	const buttons = panel.querySelectorAll<HTMLButtonElement>("[data-action]");
	let timer: ReturnType<typeof setTimeout>;
	function reset(note = initial) {
		clearTimeout(timer);
		worker?.terminate();
		worker = undefined;
		board.inert = true;
		panel.setAttribute("aria-busy", "false");
		for (const seat of board.querySelectorAll("[data-booked]"))
			seat.removeAttribute("data-booked");
		for (const count of board.querySelectorAll("[data-count]"))
			count.textContent = "";
		status.textContent = note;
	}
	reset();
	panel.setAttribute("aria-busy", "true");
	async function launch() {
		try {
			const failure = placementBlocker("workerd", await inspectDevice());
			if (stop.signal.aborted) return;
			if (failure) return reset(failure);
			status.textContent = "Opening the booking desk…";
			worker = new Worker(base + "browser/workerd.js", { type: "module" });
			timer = setTimeout(
				() => reset("Could not open the booking desk. Check your connection."),
				120000,
			);
			worker.onerror = () =>
				reset("The worker stopped. Close other apps and try again.");
			worker.onmessage = ({ data }) => {
				if (data.error) return reset(data.error);
				if (data.step) {
					status.textContent = "Checking saved seats…";
					return;
				}
				clearTimeout(timer);
				board.inert = false;
				panel.setAttribute("aria-busy", "false");
				save(data.counts);
				for (const el of buttons) el.disabled = false;
				panel.querySelectorAll<HTMLElement>("[data-show]").forEach((row, i) => {
					const n = data.counts[i];
					guideElement(row, "[data-count]").textContent = n + " of 8 booked";
					row.querySelectorAll("i").forEach((el, j) => {
						el.toggleAttribute("data-booked", j < n);
					});
					guideElement<HTMLButtonElement>(
						row,
						"[data-action=reserve]",
					).disabled = n === 8;
					guideElement<HTMLButtonElement>(row, "[data-action=clear]").disabled =
						n === 0;
				});
				status.textContent = "Bookings are saved on this device.";
			};
		} catch (error) {
			reset(error instanceof Error ? error.message : "Unavailable.");
		}
	}
	void launch();
	for (const el of buttons) {
		el.onclick = () => {
			for (const item of buttons) item.disabled = true;
			status.textContent = "Saving…";
			timer = setTimeout(
				() => reset("Could not confirm the booking. Reopen to check."),
				15000,
			);
			worker?.postMessage({
				show: el.closest<HTMLElement>("[data-show]")?.dataset.show,
				action: el.dataset.action,
			});
		};
	}
	return () => {
		stop.abort();
		reset();
	};
}
