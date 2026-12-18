import { guideElement } from "../guide-element.js";
import { infer } from "./model.js";
import type { Task } from "./tasks.js";

const kit = [
	"tent",
	"water",
	"map",
	"sunscreen",
	"flashlight",
	"jacket",
	"passport",
	"towel",
	"hat",
	"umbrella",
	"socks",
	"boots",
	"charger",
	"snacks",
	"book",
	"food",
	"camera",
	"phone",
	"helmet",
	"shoes",
	"blanket",
	"coat",
];
export function mountPacking(
	panel: HTMLElement,
	source: string,
	read: () => Task[],
	save: (item: string) => Promise<void>,
	signal: AbortSignal,
) {
	const trip = guideElement<HTMLInputElement>(panel, "[data-trip]");
	const ask = guideElement<HTMLButtonElement>(panel, "[data-suggest]");
	const result = guideElement<HTMLElement>(panel, "[data-suggestion]");
	const edit = guideElement<HTMLInputElement>(panel, "[data-edit]");
	const add = guideElement<HTMLButtonElement>(panel, "[data-confirm]");
	const note = guideElement<HTMLElement>(panel, "[data-note]");
	const report = (text: string) => {
		if (!signal.aborted) note.textContent = text;
	};

	ask.disabled = trip.disabled = false;
	panel.setAttribute("aria-busy", "false");
	add.disabled = false;
	result.hidden = true;
	report("About 160 MB on first use. Your list stays here.");
	trip.oninput = () => {
		result.hidden = true;
	};
	ask.onclick = async () => {
		result.hidden = true;
		const destination = trip.value.trim();
		if (!destination) return report("Describe your trip first.");
		ask.disabled = trip.disabled = true;
		panel.setAttribute("aria-busy", "true");
		try {
			const previously = read()
				.slice(-8)
				.map((item) => item.text.slice(0, 60))
				.join(", ");
			const items = kit.filter(
				(name) => !read().some((t) => t.text.toLowerCase().includes(name)),
			);
			if (!items.length)
				return report("Your list already covers the packing kit.");
			const prompt =
				"I am going on " +
				destination +
				". " +
				(previously ? "I already have " + previously + ". " : "") +
				"What is the most important item I should pack?";
			const answer = await infer(
				"",
				[{ role: "user", content: prompt }],
				report,
				signal,
				source,
				items,
			);
			if (signal.aborted) return;
			edit.value = (answer.split("\n")[0] ?? "").trim().slice(0, 160);
			result.hidden = false;
			report("Check the suggestion before adding it.");
		} catch (error) {
			report(error instanceof Error ? error.message : "Please try again.");
		} finally {
			if (!signal.aborted) {
				ask.disabled = trip.disabled = false;
				panel.setAttribute("aria-busy", "false");
			}
		}
	};
	add.onclick = async () => {
		const text = edit.value.trim();
		if (!text) return report("Enter an item first.");
		if (read().some((item) => item.text.toLowerCase() === text.toLowerCase()))
			return report(
				"That item is already on your list. Edit the suggestion to add something else.",
			);
		add.disabled = ask.disabled = true;
		try {
			await save(text);
			if (signal.aborted) return;
			result.hidden = true;

			report("Added to your list.");
		} catch (error) {
			report(error instanceof Error ? error.message : "Please try again.");
		} finally {
			if (!signal.aborted) add.disabled = ask.disabled = false;
		}
	};
}

export const packingForm = `<label>What are you packing for?<input data-trip maxlength="100" type="text" value="a weekend camping by a lake"></label>
<button type="button" class="btn btn-primary" data-suggest>Suggest an item</button>
<p data-note role="status"></p>
<div data-suggestion hidden><label>Suggested item<input type="text" maxlength="160" data-edit></label>
<button type="button" data-confirm>Add to list</button></div>`;
