import type { DestinationDialog } from "../../destination.js";
import { guideElement } from "../../guide-element.js";
import type { RoutingRules } from "../../routing-rules.js";
import { validBudget } from "../budget.js";
import { remembered } from "../connection/providers.js";
import { dailyLimit } from "../spending.js";
import { SANDBOX_PROVIDERS, type SandboxKind } from "./providers.js";
import { chooseSandbox } from "./route.js";

const rules = [
	{ id: "any", title: "Lowest price", detail: "Allow any kind of sandbox." },
	{
		id: "vm",
		title: "Require a virtual machine",
		detail: "Compare only VMs and microVMs.",
	},
	{
		id: "container",
		title: "Require a container",
		detail: "Exclude virtual machines.",
	},
] as const;

export function sandboxControls(
	root: HTMLElement,
	dialog: DestinationDialog,
	changed: () => void,
) {
	const story = guideElement(root, "[data-story=sandbox]");
	const get = (s: string) => guideElement<HTMLElement>(story, s);
	const relay = guideElement<HTMLDialogElement>(story, "[data-relay]");
	const include = guideElement<HTMLInputElement>(
		root,
		"[name=include-provider]",
	);
	const keys = new Map<string, string>();
	const excluded = new Set<string>();
	let kind: SandboxKind = "any",
		cents = 1;
	const hosted = () =>
		!!story.querySelector("[data-host=cloudflare][aria-pressed=true]");
	const toggle = guideElement<HTMLElement>(root, "[data-relay-open]");
	toggle.onclick = () => relay.showModal();
	for (const close of relay.querySelectorAll<HTMLButtonElement>(
		"header button,footer button",
	))
		close.onclick = () => relay.close();

	const stored = (id: string) => !hosted() && remembered(root, id);
	const hasKey = (id: string) => keys.has(id) || stored(id);
	const hasKeys = () => SANDBOX_PROVIDERS.some((p) => hasKey(p.id));
	const saved = () =>
		SANDBOX_PROVIDERS.filter(
			(p) =>
				!keys.has(p.id) &&
				stored(p.id) &&
				!excluded.has(p.id) &&
				(kind === "any" || p.kind === kind),
		).map((p) => p.id);
	function quote(rule: string, limit: number) {
		const eligible = SANDBOX_PROVIDERS.filter(
			(p) => !excluded.has(p.id) && (rule === "any" || p.kind === rule),
		);
		if (!eligible.length)
			throw Error(
				"No enabled provider meets this rule. Select a provider to include it.",
			);
		const connected = eligible.filter((p) => hasKey(p.id));
		if (hasKeys() && !connected.length)
			throw Error(
				"No provider with a key meets this rule. Add a matching key or change the rule.",
			);
		const pick = chooseSandbox(connected.length ? connected : eligible, limit);
		const reason = connected.length
			? "Lowest estimate among eligible providers with keys."
			: "Price comparison only. Add a provider key to run.";
		return { pick, reason };
	}
	const title = (p: (typeof SANDBOX_PROVIDERS)[number]) =>
		p.label + " · " + p.estimatedCents + "¢ estimated";
	function routing(): RoutingRules {
		return {
			current: kind,
			rules: [...rules],
			budget: {
				unit: "run",
				cents,
				amounts: [0.02, 0.05, 1],
				note: "One minute of compute. Actual charges may vary.",
			},
			preview(rule, limit) {
				const { pick, reason } = quote(rule, limit);
				return [title(pick), reason];
			},
			save(rule, limit) {
				kind = rules.find((r) => r.id === rule)?.id ?? "any";
				cents = limit;
			},
		};
	}
	function open(id: string) {
		const p = SANDBOX_PROVIDERS.find((item) => item.id === id);
		if (!p) return;
		const connected =
			(root.hasAttribute("data-companion") || root.hasAttribute("data-edge")) &&
			!root.hasAttribute("data-offline");
		const { get: field, secret } = dialog;
		include.checked = !excluded.has(id);
		secret.placeholder = stored(id)
			? "Using saved key · optional override"
			: "";
		secret.value = keys.get(id) ?? "";
		secret.disabled = !include.checked;
		secret.oninput = () => secret.setCustomValidity("");
		include.onchange = () => {
			secret.disabled = !include.checked;
		};
		field("[data-key-editor]").hidden = !connected;
		field("[data-key-help]").textContent = root.hasAttribute("data-edge")
			? hosted()
				? "This site passes the key through your Cloudflare relay to this provider."
				: "This site sends the key to this provider for one run."
			: hosted()
				? "The key passes through your Cloudflare relay for this run only."
				: "Only the desktop companion and this provider receive this key.";
		field("[data-key-link]").setAttribute("href", p.keyUrl);
		field("[data-rates]").setAttribute("href", p.source);
		field("[data-box-warning]").textContent =
			(kind !== "any" && kind !== p.kind
				? "Your isolation rule excludes this provider. "
				: "") +
			(connected
				? "HoBo requests deletion after running. Check cleanup and final charges with the provider."
				: "Add keys in the desktop companion. Save your choices, then choose Set up providers.");
		dialog.open(
			"box",
			p.label + " · " + p.machine,
			p.description + " Estimate for one minute is " + p.estimatedCents + "¢.",
			() => {
				const key = secret.value.trim();
				if (include.checked && key && !/^[!-~]{1,4096}$/u.test(key)) {
					secret.setCustomValidity("Enter a key without spaces.");
					secret.reportValidity();
					return false;
				}
				if (include.checked) excluded.delete(id);
				else excluded.add(id);
				if (include.checked && key) keys.set(id, key);
				else keys.delete(id);
				changed();
				return true;
			},
		);
	}
	function update() {
		const effective = dailyLimit(cents);
		const panel = get("[data-sandbox-estimate]");
		const routed =
			story.querySelector<HTMLElement>("[data-routed]")?.dataset.target;
		get("[data-limit-note]").textContent =
			(kind === "any"
				? "Lowest price"
				: kind === "vm"
					? "VM only"
					: "Container only") +
			" · " +
			effective +
			"¢ limit per run";
		get("[data-relay-note]").textContent = hosted()
			? "First approve a temporary relay. It receives your keys for this run only."
			: root.hasAttribute("data-edge")
				? "This site sends keys to providers for one run."
				: "Your keys stay between the companion and each provider.";
		toggle.textContent = hosted() ? "Hosting on Cloudflare" : "Router hosting";
		let winner = "";
		let description = "";
		try {
			const { pick, reason } = quote(kind, effective);
			winner = pick.id;
			guideElement(panel, "strong").textContent = title(pick);
			description = reason;
		} catch (error) {
			guideElement(panel, "strong").textContent = "No eligible sandbox";
			description =
				error instanceof Error ? error.message : "Check your limit.";
		}
		guideElement(panel, "p").textContent = description;
		panel.hidden = !!routed;
		for (const [i, p] of SANDBOX_PROVIDERS.entries()) {
			const target = get("[data-target=" + p.id + "]");
			const off = excluded.has(p.id);
			const blocked = kind !== "any" && p.kind !== kind;
			const chosen = !routed && winner === p.id;
			target.toggleAttribute("data-excluded", off || blocked);
			target.toggleAttribute("data-quoted", chosen);
			const path = get('[data-path="' + i + '"]');
			path.toggleAttribute("data-quoted", chosen);
			if (chosen) path.parentElement?.append(path);
			guideElement(target, ".quote-cost b").textContent =
				p.estimatedCents + "¢";
			guideElement(target, ".quote-cost small").textContent = off
				? "Off"
				: blocked
					? "Excluded"
					: p.id === routed
						? "Ran here"
						: keys.has(p.id)
							? "Key added"
							: stored(p.id)
								? "Saved"
								: p.estimatedCents > effective
									? "Over limit"
									: chosen
										? "Preview"
										: "Set up";
		}
		return winner;
	}
	function handoff(params: URLSearchParams, active: boolean) {
		for (const k of ["mode", "isolation", "router", "boxLimit", "omit"])
			params.delete(k);
		if (!active) return;
		params.set("mode", "remote");
		params.set("isolation", kind);
		params.set("router", hosted() ? "cloudflare" : "local");
		params.set("boxLimit", String(cents));
		if (excluded.size) params.set("omit", Array.from(excluded).join(","));
	}
	function restore(params: URLSearchParams) {
		kind = rules.find((r) => r.id === params.get("isolation"))?.id ?? "any";
		const limit = Number(params.get("boxLimit"));
		if (params.has("boxLimit") && validBudget(limit)) cents = limit;
		for (const p of SANDBOX_PROVIDERS)
			if (params.get("omit")?.split(",").includes(p.id)) excluded.add(p.id);
		if (params.get("router") === "cloudflare")
			for (const el of story.querySelectorAll<HTMLElement>("[data-host]"))
				el.setAttribute(
					"aria-pressed",
					String(el.dataset.host === "cloudflare"),
				);
	}
	function input() {
		const effective = dailyLimit(cents);
		quote(kind, effective);
		if (!hasKeys()) throw Error("Add a provider key first.");
		const selected: Record<string, string> = {};
		for (const p of SANDBOX_PROVIDERS) {
			const key = keys.get(p.id);
			if (key && !excluded.has(p.id) && (kind === "any" || kind === p.kind))
				selected[p.id] = key;
		}
		return { kind, cents: effective, ...selected };
	}
	return {
		routing,
		open,
		update,
		handoff,
		restore,
		input,
		clear: () => keys.clear(),
		hasKeys,
		saved,
	};
}
