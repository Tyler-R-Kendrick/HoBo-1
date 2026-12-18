import { parseAppDirectory } from "../../_generated/cue/data_models/parse.js";
import { parseJsonTree } from "../json-inspect.js";
import { trialAvailable } from "./app-directory.js";
import { buttonSnippets } from "./handoff.js";

export function connectButtons() {
	const root = document.querySelector<HTMLElement>("[data-publisher]");
	const appId = root?.querySelector<HTMLSelectElement>("#listing");
	const source = root?.querySelector<HTMLSelectElement>("#source");
	const intent = root?.querySelector<HTMLSelectElement>("#intent");
	const trialOption = intent?.querySelector<HTMLOptionElement>(
		'option[value="try"]',
	);
	const preview = root?.querySelector<HTMLAnchorElement>("[data-preview]");
	const badgeImage = preview?.querySelector("img");
	const pin = root?.querySelector("[data-pin]");
	const info = root?.querySelector("[data-availability]");
	const repository = root?.querySelector<HTMLInputElement>("[data-repository]");
	const result = root?.querySelector("[data-match]");
	const lookup = root?.querySelector<HTMLButtonElement>("button[data-find]");
	const status = root?.querySelector('[role="status"]');
	if (
		!root?.dataset.publisher ||
		!root.dataset.review ||
		!appId ||
		!source ||
		!intent ||
		!preview ||
		!badgeImage ||
		!pin ||
		!info ||
		!trialOption ||
		!status ||
		!repository ||
		!result ||
		!lookup
	)
		return;
	const { apps } = parseAppDirectory(parseJsonTree(root.dataset.publisher));
	const destination = new URL(root.dataset.review);
	const formats = Array.from(
		root.querySelectorAll<HTMLElement>("[data-format]"),
	);
	const refresh = () => {
		const app = apps.find((item) => item.id === appId.value);
		for (const format of formats) {
			const button = format.querySelector("button");
			if (button) button.disabled = !app;
		}
		if (!app) {
			preview.hidden = true;
			preview.removeAttribute("href");
			pin.textContent = "no selection";
			status.textContent = "Choose a reviewed app before copying a link.";
			for (const field of root.querySelectorAll("textarea")) field.value = "";
			return;
		}
		trialOption.disabled = !trialAvailable(app, Date.now());
		if (trialOption.disabled && intent.value === "try")
			intent.value = "compare";
		const action = intent.value;
		if (action !== "try" && action !== "deploy" && action !== "compare") return;
		const { url, label, html, markdown, badge } = buttonSnippets(
			destination,
			app,
			action,
			source.value === "catalog" ? "catalog" : "repository",
		);
		info.textContent =
			action === "deploy"
				? "This link opens a review. Live hosting is unavailable."
				: trialOption.disabled
					? "No current browser trial. You can link to a review."
					: "The visitor chooses whether to run anything.";
		status.textContent = "";
		preview.href = url.href;
		badgeImage.alt = label;
		badgeImage.src = badge.pathname;
		preview.hidden = false;
		pin.textContent = `${app.repository} @ ${app.revision}`;
		for (const format of formats) {
			const field = format.querySelector("textarea");
			if (field)
				field.value = format.dataset.format === "HTML" ? html : markdown;
		}
	};
	for (const format of formats) {
		const button = format.querySelector("button");
		const field = format.querySelector("textarea");
		if (!button || !field) continue;
		button.addEventListener("click", async () => {
			refresh();
			try {
				await navigator.clipboard.writeText(field.value);
				status.textContent = `${format.dataset.format} copied.`;
			} catch {
				field.focus();
				field.select();
				status.textContent =
					"Select Copy from your browser menu to copy the highlighted text.";
			}
		});
	}
	lookup.addEventListener("click", () => {
		const candidate = repository.value.trim().toLowerCase();
		repository.value = "";
		const matches = apps.filter((app) => {
			const name = app.repository.toLowerCase();
			return candidate === name || candidate === `https://github.com/${name}`;
		});
		const [first] = matches;
		if (!first) {
			appId.selectedIndex = -1;
			refresh();
			result.textContent =
				"No reviewed match. Use a public owner and project name without any extra parameters.";
			return;
		}
		source.value = "repository";
		appId.value = first.id;
		refresh();
		result.textContent = `Matched ${first.repository}. Reviewed apps include ${matches.map((app) => app.title).join(", ")}.`;
	});
	repository.addEventListener("keydown", (event) => {
		if (event.key === "Enter" && !event.isComposing) lookup.click();
	});
	root.addEventListener("change", (event) => {
		if (event.target === appId) result.textContent = "";
		refresh();
	});
	window.addEventListener("pageshow", refresh);
	document.addEventListener("visibilitychange", refresh);
	refresh();
}
