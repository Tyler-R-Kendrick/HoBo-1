import { guideElement } from "./guide-element.js";
import { daily, dailyLimit, setDaily } from "./live/spending.js";

export type Rule = {
	id: string;
	title: string;
	detail: string;
	fixed?: boolean;
};
export type RoutingRules = {
	current: string;
	rules: Rule[];
	budget?: {
		unit: string;
		cents: number;
		amounts: number[];
		whole?: boolean;
		note: string;
	};
	preview: (rule: string, cents: number) => [string, string];
	save: (rule: string, cents: number) => void;
};

export function routingDialog(root: HTMLElement) {
	const dialog = guideElement<HTMLDialogElement>(root, "[data-routing]");
	const form = guideElement(dialog, "form");
	const rules = guideElement(dialog, "[data-rules]");
	const amounts = guideElement(dialog, "[data-amounts]");
	const limit = guideElement<HTMLInputElement>(dialog, "[name=amount]");
	const shared = guideElement<HTMLElement>(dialog, "[data-daily]");
	const total = guideElement<HTMLInputElement>(dialog, "[name=daily]");
	const help = guideElement(dialog, "#daily-help");
	const custom = guideElement<HTMLButtonElement>(dialog, "[data-custom]");
	const amountField = guideElement(dialog, "[data-cost-options] label");
	const apply = guideElement<HTMLButtonElement>(dialog, "[type=submit]");
	const set = (name: string, value: string) => {
		guideElement(dialog, "[data-" + name + "]").textContent = value;
	};
	for (const button of dialog.querySelectorAll<HTMLButtonElement>(
		"[data-close]",
	))
		button.onclick = () => dialog.close();

	function open(scope: string, config: RoutingRules, saved: () => void) {
		const { budget } = config;
		set("scope", scope);
		shared.hidden = !budget;
		total.disabled = !budget;
		total.value = "";
		if (budget) {
			try {
				const today = daily();
				total.value = today.limit;
				help.textContent =
					today.used +
					"¢ used or reserved here today. Each run reserves its limit until confirmed. Resets at midnight UTC.";
			} catch {
				total.disabled = true;
				help.textContent =
					"Allow site storage to track spending in this browser.";
			}
		}
		const initial = total.value;
		rules.replaceChildren();
		amounts.replaceChildren();
		let current = config.current;
		for (const rule of config.rules) {
			const label = document.createElement("label");
			const radio = document.createElement("input");
			radio.type = "radio";
			radio.name = "rule";
			radio.value = rule.id;
			radio.checked = current === rule.id;
			const title = document.createElement("strong");
			title.textContent = rule.title;
			const detail = document.createElement("span");
			detail.textContent = rule.detail;
			label.append(radio, title, detail);
			rules.append(label);
		}
		limit.step = budget?.whole ? "1" : "0.0001";
		limit.value = String(budget?.cents ?? 0);
		function editAmount(edit: boolean) {
			custom.hidden = edit;
			amountField.hidden = !edit;
		}
		editAmount(!!budget && !budget.amounts.includes(budget.cents));
		custom.onclick = () => {
			editAmount(true);
			limit.focus({ preventScroll: true });
			limit.select();
		};
		for (const amount of budget?.amounts ?? []) {
			const btn = document.createElement("button");
			btn.type = "button";
			btn.textContent = amount ? amount + "¢" : "Free";
			btn.dataset.amount = String(amount);
			btn.onclick = () => {
				limit.valueAsNumber = amount;
				editAmount(false);
				update();
			};
			amounts.append(btn);
		}
		function update() {
			current = guideElement<HTMLInputElement>(rules, ":checked").value;
			const fixed =
				!budget || !!config.rules.find((r) => r.id === current)?.fixed;
			limit.disabled = fixed;
			guideElement(dialog, "[data-cost-options]").hidden = fixed;
			guideElement(dialog, "[data-no-cost]").hidden = !fixed;
			set("cost-label", budget ? "Budget per " + budget.unit : "Budget");
			set(
				"cost-help",
				!budget
					? ""
					: fixed
						? "Choose another rule to compare paid services."
						: budget.note,
			);
			const cents = fixed ? 0 : limit.valueAsNumber;
			for (const btn of amounts.querySelectorAll("button"))
				btn.setAttribute(
					"aria-pressed",
					String(Number(btn.dataset.amount) === cents),
				);
			apply.disabled =
				(!fixed && !limit.validity.valid) || !total.validity.valid;
			try {
				const effective = budget
					? dailyLimit(cents, budget.whole, total.value)
					: cents;
				if (budget && !total.disabled) {
					const { used } = daily();
					help.textContent =
						used +
						"¢ used or reserved here today. " +
						(effective < cents
							? "Daily budget limits this " +
								budget.unit +
								" to " +
								effective +
								"¢. "
							: "") +
						"Resets at midnight UTC.";
				}
				const [title, detail] = apply.disabled
					? [
							"Check your limit",
							budget?.whole
								? "Use whole cents from 0 to 100."
								: "Use 0 to 100 cents with up to four decimal places.",
						]
					: config.preview(current, effective);
				set("prediction", title);
				set("explanation", detail);
			} catch (error) {
				set("prediction", "No route yet");
				set(
					"explanation",
					error instanceof Error ? error.message : "Check the rules.",
				);
			}
		}
		form.oninput = update;
		form.onsubmit = (event) => {
			event.preventDefault();
			if (apply.disabled) return;
			if (budget && !total.disabled && initial !== total.value) {
				try {
					setDaily(total.value);
				} catch {
					help.textContent =
						"Couldn’t save the daily limit. Check site storage.";
					return;
				}
			}
			config.save(current, limit.disabled ? 0 : limit.valueAsNumber);
			dialog.close();
			saved();
		};
		update();
		dialog.showModal();
		guideElement(dialog, ".routing-body").scrollTop = 0;
	}
	return {
		open,
		close: () => dialog.close(),
		refresh: () => {
			if (dialog.open) form.dispatchEvent(new Event("input"));
		},
	};
}
