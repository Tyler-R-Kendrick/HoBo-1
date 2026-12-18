import type { RoutingRules, Rule } from "./routing-rules.js";

const destinations = (story: HTMLElement) =>
	Array.from(story.querySelectorAll<HTMLButtonElement>("button[data-target]"));
const active = (target: HTMLElement) =>
	target.getAttribute("aria-pressed") === "true";
const browser = (target: HTMLElement) => target.dataset.target === "browser";

export function enforceAppRules(story: HTMLElement, latest?: HTMLElement) {
	const mode = story.dataset.copyRule;
	const targets = destinations(story);
	let used = false;
	for (const target of targets) {
		target.disabled = mode === "private" && !browser(target);
		if (target.disabled) target.setAttribute("aria-pressed", "false");
		else if (mode === "single" && !browser(target) && active(target)) {
			if (latest ? latest !== target : used)
				target.setAttribute("aria-pressed", "false");
			used = true;
		}
	}
	const hint = story.querySelector(".destination-title span");
	if (hint) {
		story.dataset.normalHint ??= hint.textContent ?? "";
		hint.textContent =
			mode === "private"
				? "Private preview only"
				: mode === "single"
					? "Choose one destination"
					: story.dataset.normalHint;
	}
}

export function appRules(story: HTMLElement): RoutingRules {
	const targets = destinations(story);
	const clouds = targets.filter((t) => !browser(t));
	const multi = clouds.length > 1;
	const selected = clouds
		.filter(active)
		.map((t) => t.querySelector("[data-name]")?.textContent);
	const rules: Rule[] = [
		{
			id: "all",
			title: multi ? "Allow multiple copies" : "Allow publishing",
			detail: multi
				? "Make a separate copy in each cloud you approve."
				: "Review the cloud before publishing a copy.",
		},
	];
	if (multi)
		rules.push({
			id: "single",
			title: "Limit to one cloud copy",
			detail: "Choosing a new cloud replaces the previous selection.",
		});
	if (targets.some(browser))
		rules.push({
			id: "private",
			title: "Block public copies",
			detail: "Only run here. Block all cloud destinations.",
		});
	return {
		current: story.dataset.copyRule ?? "all",
		rules,
		preview(rule) {
			if (rule === "private")
				return ["This browser only", "Your app stays on this device."];
			if (!selected.length)
				return [
					targets.some((t) => browser(t) && active(t))
						? "Private preview selected"
						: "Choose a destination next",
					"HoBo will ask before publishing anything.",
				];
			return [
				rule === "single" ? (selected[0] ?? "One cloud") : selected.join(" + "),
				rule === "single" && selected.length > 1
					? selected.slice(1).join(" and ") + " will be deselected."
					: "You still approve each new copy before publishing.",
			];
		},
		save(rule) {
			story.dataset.copyRule = rule;
			enforceAppRules(story);
		},
	};
}
