import { guideElement } from "../guide-element.js";
import { memory } from "./memory.js";
import { mountPacking } from "./packing.js";

export function planner(panel: HTMLElement, base: string) {
	const stop = new AbortController();
	const list = memory(base);
	const state = guideElement<HTMLElement>(panel, "[data-items]");
	const form = guideElement<HTMLElement>(panel, "[data-assistant]");
	function draw() {
		if (stop.signal.aborted) return;
		state.replaceChildren();
		for (const item of list.value.slice(-8)) {
			const row = document.createElement("li");
			row.textContent = item.text;
			if (item.completed) row.style.textDecoration = "line-through";
			state.append(row);
		}
		if (!list.value.length)
			state.textContent = "Your list is empty. Ask for an idea to get started.";
	}
	form.inert = true;
	guideElement<HTMLElement>(form, "[data-suggestion]").hidden = true;
	guideElement<HTMLElement>(form, "[data-note]").textContent = "";
	state.textContent = "Opening your saved list…";
	void list
		.open()
		.then(() => {
			if (stop.signal.aborted) return;
			if (!list.durable)
				throw new Error("Allow browser storage to save items between visits.");
			draw();
			form.inert = false;
			panel.setAttribute("aria-busy", "false");
			mountPacking(
				form,
				base + "browser/model.js",
				() => list.value,
				async (text) => {
					await list.save([...list.value, { text, completed: false }]);
					draw();
				},
				stop.signal,
			);
		})
		.catch((error) => {
			if (!stop.signal.aborted) {
				state.textContent = error.message;
				panel.setAttribute("aria-busy", "false");
			}
		});
	return () => stop.abort();
}
