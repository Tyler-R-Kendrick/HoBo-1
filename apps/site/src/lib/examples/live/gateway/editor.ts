import { guideElement } from "../../guide-element.js";
import {
	customEndpoint,
	type Endpoints,
	modelId,
	type Offer,
	type Provider,
} from "./catalog.js";
export function providerEditor(
	story: HTMLElement,
	changed: (tag: string, id: string) => void,
	estimate: (model: Offer) => string,
) {
	const panel = guideElement<HTMLDialogElement>(story, "[data-policy]");
	const get = (s: string) => guideElement(panel, s);
	const field = (s: string) => guideElement<HTMLInputElement>(panel, s);
	const secret = field("#provider-secret");
	const endpoint = field("[data-api-url]");
	const identifier = field("[data-custom-model]");
	const input = field("[data-custom-in]");
	const output = field("[data-custom-out]");
	const local = field("[data-loopback] input");
	const search = field("[data-find-model]");
	const list = get("[data-model-options]");
	const edit = get("[data-edit-endpoint]");
	const note = get("[data-catalog-note]");
	const message = get("[data-model-error]");
	const save = guideElement<HTMLButtonElement>(panel, "[data-done]");
	const keys: Record<string, string> = {};
	const endpoints: Endpoints = {};
	let source: Provider;
	let custom = false;
	let selected = "";
	let catalog: Offer[] = [];
	let loading = true;
	function render() {
		if (!panel.open || custom) return;
		const choices = catalog.filter((m) => m.tag === source.tag);
		const query = search.value.trim().toLowerCase();
		list.replaceChildren();
		const items = choices.filter((m) =>
			(m.name + " " + m.id).toLowerCase().includes(query),
		);
		for (const model of items) {
			const label = document.createElement("label");
			label.title = model.id;
			const radio = document.createElement("input");
			radio.type = "radio";
			radio.name = "gateway-model";
			radio.value = model.id;
			radio.checked = model.id === selected;
			radio.onchange = () => {
				selected = model.id;
				save.disabled = false;
				message.textContent = "";
				note.textContent = estimate(model);
			};
			const title = document.createElement("span");
			const heading = document.createElement("strong");
			heading.textContent = model.name;
			const detail = document.createElement("small");
			detail.textContent = model.id;
			title.append(heading, detail);
			label.append(radio, title);
			for (const value of [model.input, model.output]) {
				const rate = document.createElement("span");
				rate.textContent = "$" + value;
				label.append(rate);
			}
			list.append(label);
		}
		save.disabled = !items.some((m) => m.id === selected);
		if (!items.length)
			list.textContent = choices.length
				? "No matches. Try a different name."
				: loading
					? "Checking available models…"
					: "Catalog unavailable. Reopen to retry.";
		const choice = items.find((m) => m.id === selected);
		note.textContent = choice
			? estimate(choice)
			: "Select a model to see its cost for this question.";
	}
	function syncEndpoint() {
		const saved = endpoints[source.tag];
		const active = custom ? (saved?.url ?? source.endpoint) : source.endpoint;
		endpoint.value = active;
		identifier.value = custom ? (saved?.model.id ?? "") : "";
		input.value = custom ? (saved?.model.input ?? "") : "";
		output.value = custom ? (saved?.model.output ?? "") : "";
		secret.value = "";
		local.checked = false;
		get("[data-catalog]").hidden = custom;
		get("[data-custom-api]").hidden = !custom;
		get("[data-get-key]").hidden = custom;
		edit.textContent = custom ? "Use official API" : "Edit endpoint";
		get("[data-address]").textContent = custom
			? "Custom endpoint"
			: new URL(source.endpoint).hostname;
		get("[data-address]").title = custom ? "" : source.endpoint;
		get("[data-key-note]").textContent = custom
			? "Use a key issued by this server only."
			: "You can preview prices without a key. Keys clear after each run.";
		message.textContent = "";
		save.disabled = false;
		updateLocal();
		render();
	}
	function updateLocal() {
		const url = URL.parse(endpoint.value);
		get("[data-loopback]").hidden =
			!custom ||
			!url ||
			!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
		local.checked = false;
		secret.disabled = false;
	}
	endpoint.oninput = () => {
		secret.value = "";
		updateLocal();
	};
	local.onchange = () => {
		secret.disabled = local.checked;
		secret.value = "";
	};
	edit.onclick = () => {
		custom = !custom;
		if (!custom && endpoints[source.tag]) selected = source.initial;
		syncEndpoint();
	};
	search.oninput = () => {
		render();
		list.scrollTop = 0;
	};
	for (const close of panel.querySelectorAll<HTMLButtonElement>(
		"[data-dismiss]",
	))
		close.onclick = () => panel.close();
	panel.onclose = () => {
		secret.value = "";
	};
	save.onclick = () => {
		try {
			const tag = source.tag;
			if (custom) {
				const url = customEndpoint(tag, endpoint.value);
				if (url === source.endpoint)
					throw new Error("Choose the official API to see its models.");
				const id = identifier.value.trim();
				if (!modelId.test(id)) throw new Error("Enter a valid model ID.");
				if (
					[input, output].some((f) => !/^\d{1,5}(?:\.\d{1,6})?$/u.test(f.value))
				)
					throw new Error("Enter both rates. Use 0 for free models.");
				endpoints[tag] = {
					url,
					model: {
						id,
						name: id,
						tag,
						provider: new URL(url).hostname + " (" + source.name + " API)",
						input: input.value,
						output: output.value,
					},
				};
				selected = id;
			} else delete endpoints[tag];
			keys[tag] = custom && local.checked ? "local" : secret.value.trim();
			panel.close();
			changed(tag, selected);
		} catch (error) {
			message.textContent =
				error instanceof Error ? error.message : "Check your settings.";
		}
	};
	function open(provider: Provider, id: string, allowCustom: boolean) {
		source = provider;
		selected = id;
		custom = !!endpoints[source.tag];
		search.value = "";
		search.hidden = source.tag === "anthropic" || source.tag === "openai";
		get("h2").textContent =
			source.tag === "vercel" ? "Vercel AI Gateway" : source.name;
		guideElement<HTMLAnchorElement>(panel, "[data-get-key]").href = source.keys;
		edit.hidden =
			!allowCustom || !(source.tag === "openai" || source.tag === "anthropic");
		syncEndpoint();
		secret.value = keys[source.tag] ?? "";
		if (custom && secret.value === "local" && !get("[data-loopback]").hidden) {
			secret.value = "";
			secret.disabled = local.checked = true;
		}
		panel.showModal();
		render();
		get(".policy-body").scrollTop = 0;
		list.scrollTop = Math.max(
			0,
			(list.querySelector("input:checked")?.closest("label")?.offsetTop ?? 0) -
				list.clientHeight / 2,
		);
	}
	return {
		open,
		keys,
		endpoints,
		setOffers: (items: Offer[], pending: boolean) => {
			const wasReady = catalog.length > 0;
			catalog = items;
			loading = pending;
			if (panel.open && wasReady && search.hidden) {
				const choice = catalog.find(
					(m) => m.id === selected && m.tag === source.tag,
				);
				if (choice) note.textContent = estimate(choice);
				return;
			}
			render();
		},
		clear: () => {
			for (const name of Object.keys(keys)) delete keys[name];
			secret.value = "";
		},
	};
}
