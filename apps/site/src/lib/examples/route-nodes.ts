import { guideElement } from "./guide-element.js";

export function routeNodes(
	root: HTMLElement,
	swap: (id: string) => void,
	configure: (target?: string) => void,
) {
	const dialog = guideElement<HTMLDialogElement>(root, "[data-config]");
	const options = guideElement(root, "[data-options]");
	const catalog = guideElement(root, "nav");
	const title = guideElement(dialog, "h2");
	const summary = guideElement(root, "[data-summary]");
	guideElement<HTMLElement>(dialog, "[data-dismiss]").onclick = () =>
		dialog.close();

	function show(name: string, info: string) {
		title.textContent = name;
		summary.textContent = info;
		dialog.showModal();
		dialog.scrollTop = 0;
	}

	function choice(
		name: string,
		info: string,
		selected: boolean,
		apply: () => void,
	) {
		const button = document.createElement("button");
		button.type = "button";
		const label = document.createElement("strong");
		label.textContent = name;
		const detail = document.createElement("span");
		detail.textContent = info;
		button.append(label, detail);
		button.setAttribute("aria-pressed", String(selected));
		button.onclick = () => {
			dialog.close();
			if (!selected) apply();
		};
		options.append(button);
		return button;
	}

	for (const pick of catalog.querySelectorAll<HTMLElement>("[data-pick]")) {
		pick.onclick = (event) => {
			if (event.ctrlKey || event.shiftKey || event.altKey || event.metaKey)
				return;
			event.preventDefault();
			dialog.close();
			swap(pick.dataset.pick ?? "");
		};
	}
	function services(story: HTMLElement) {
		const select = guideElement<HTMLSelectElement>(story, "[name=models]");
		const descriptions = new Map([
			["cloud", "Compare models by price and quality."],
			["local", "Choose from the models installed on your device."],
			["device", "Run a small model locally with no account."],
		]);
		for (const option of select.options) {
			if (option.disabled || option.hidden) continue;
			choice(
				option.text,
				descriptions.get(option.value) ?? "",
				option.selected,
				() => {
					select.value = option.value;
					select.dispatchEvent(new Event("input", { bubbles: true }));
				},
			);
		}
		show("Model service", "HoBo will use this setting on your next run.");
	}

	for (const node of root.querySelectorAll<HTMLButtonElement>("[data-node]")) {
		node.onclick = () => {
			const story = node.closest<HTMLElement>("[data-story]");
			if (!story) return;
			options.replaceChildren();

			const action = node.dataset.node;
			catalog.hidden = action !== "source";
			if (action === "source")
				return show(
					"Switch app",
					"Each app is a Bindle. Choose one to see its destinations.",
				);
			if (action === "route" || node.dataset.target)
				return configure(node.dataset.target);
			services(story);
		};
	}
}
