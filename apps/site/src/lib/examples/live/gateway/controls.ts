import { guideElement } from "../../guide-element.js";
import type { RoutingRules } from "../../routing-rules.js";
import { post } from "../client.js";
import { remembered, savedAccess } from "../connection/providers.js";
import { budgeted, dailyLimit } from "../spending.js";
import {
	modelId,
	nativeModels,
	type Offer,
	providers,
	type RequestPolicy,
} from "./catalog.js";
import { providerEditor } from "./editor.js";
import type { Plan } from "./policy.js";

type Client = typeof import("./index.js");
type Result = Awaited<ReturnType<Client["runGateway"]>>;
const money = (value: number) =>
	value === 0 ? "Free" : Number(value.toPrecision(4)) + "¢";
const press = (element: HTMLElement, chosen: boolean) =>
	element.setAttribute("aria-pressed", String(chosen));
export function gatewayControls(
	root: HTMLElement,
	output: HTMLElement,
	base: string,
) {
	const story = guideElement<HTMLElement>(root, "[data-story=gateway]");
	const get = (s: string) => guideElement<HTMLElement>(story, s);
	const runtime = guideElement<HTMLDialogElement>(
		story,
		"[data-runtime] dialog",
	);
	guideElement<HTMLElement>(root, "[data-settings-open]").onclick = () => {
		runtime.showModal();
		guideElement(runtime, ".policy-body").scrollTop = 0;
	};
	for (const close of runtime.querySelectorAll<HTMLButtonElement>(
		"[data-settings-close]",
	))
		close.onclick = () => runtime.close();
	const limit = guideElement<HTMLInputElement>(story, "[name=model-cost]");
	const prompt = guideElement(story, "textarea");
	const presets = story.querySelectorAll<HTMLButtonElement>("[data-price]");
	const client = (): Promise<Client> =>
		import(/* @vite-ignore */ base + "gateway.mjs");
	const selected: Record<string, string> = {};
	const preferred = (tag: string) =>
		providers.find((p) => p.tag === tag) ?? providers[0];
	const hosted = () =>
		!!story.querySelector("[data-host=cloudflare][aria-pressed=true]");
	let primary: string = providers[0].tag;
	let policy = "quality";
	let result: Result | undefined;
	let offers: Offer[] = nativeModels;
	let planner: Client["planQuestion"] | undefined;
	let pending: Promise<void> | undefined;
	let fetched = 0;
	const editor = providerEditor(
		story,
		(tag, id) => {
			selected[tag] = id;
			primary = tag;
			change();
		},
		(model) => {
			if (!planner) return "Checking prices…";
			try {
				const quote = planner(
					{
						prompt: prompt.value,
						preference: "quality",
						cents: dailyLimit(limit.valueAsNumber),
						policy: { routes: [{ tag: model.tag, id: model.id }] },
					},
					[model],
				).prices[0];
				if (!quote) return "Price unavailable.";
				return (
					"This question · " +
					money(quote.maxCents) +
					" · " +
					(quote.withinBudget ? "Within" : "Over") +
					" your " +
					dailyLimit(limit.valueAsNumber) +
					"¢ limit"
				);
			} catch {
				return "Check the question and budget for an estimate.";
			}
		},
	);
	const { keys, endpoints } = editor;
	function change() {
		limit.dispatchEvent(new Event("input", { bubbles: true }));
	}
	for (const preset of presets)
		preset.onclick = () => {
			limit.value = preset.dataset.price ?? "";
			change();
		};
	const stored = (tag: string) =>
		!hosted() && !Object.keys(endpoints).length && remembered(root, tag);
	const hasKey = (tag: string) => Boolean(keys[tag]) || stored(tag);
	const connected = () => providers.some((p) => hasKey(p.tag));
	const available = () => [
		...offers.filter((m) => !endpoints[m.tag]),
		...Object.values(endpoints).map((item) => item.model),
	];
	function open(
		tag = story.querySelector<HTMLElement>("[data-provider][data-quoted]")
			?.dataset.provider ?? primary,
	) {
		const provider = preferred(tag);
		if (!pending && !offers.some((m) => m.tag === provider.tag)) void refresh();
		guideElement<HTMLInputElement>(story, "#provider-secret").placeholder =
			stored(tag) ? "Using saved key · optional override" : "";
		editor.open(
			provider,
			selected[provider.tag] ?? provider.initial,
			!hosted(),
		);
	}
	for (const provider of providers) {
		selected[provider.tag] = provider.initial;
		get("[data-provider=" + provider.tag + "]").onclick = () =>
			open(provider.tag);
	}
	function settings(
		rule = policy,
		cents = dailyLimit(limit.valueAsNumber),
	): RequestPolicy {
		const routes = [
			preferred(primary),
			...providers.filter((p) => p.tag !== primary),
		]
			.filter((p) => rule !== "only" || p.tag === primary)
			.filter((p) => !connected() || hasKey(p.tag))
			.map((p) => ({ tag: p.tag, id: selected[p.tag] ?? p.initial }));
		if (!routes.length)
			throw new Error(
				"Add a key for " +
					preferred(primary).name +
					" or change your routing rule.",
			);
		return {
			prompt: prompt.value,
			preference: rule === "economy" ? "economy" : "quality",
			cents,
			policy: { routes },
		};
	}
	function handoff(url: URL, active: boolean) {
		const params = url.searchParams;
		for (const name of [
			"primary",
			"limit",
			"rule",
			...providers.map((p) => p.tag),
		])
			params.delete(name);
		if (!active) return;
		params.set("limit", limit.value);
		params.set("primary", primary);
		params.set("rule", policy);
		for (const p of providers) params.set(p.tag, selected[p.tag] ?? p.initial);
	}
	function restore(params: URLSearchParams) {
		primary = preferred(params.get("primary") ?? "").tag;
		const rule = params.get("rule");
		if (rule === "only" || rule === "economy") policy = rule;
		if (params.has("limit")) limit.value = params.get("limit") ?? "";
		for (const p of providers) {
			const id = params.get(p.tag);
			if (id && modelId.test(id)) selected[p.tag] = id;
		}
	}
	function routing(): RoutingRules {
		return {
			current: policy,
			rules: [
				{
					id: "quality",
					title: "Prefer my selection",
					detail: "Switch if unavailable or over budget.",
				},
				{
					id: "economy",
					title: "Lowest price",
					detail: "Compare the models you connected.",
				},
				{
					id: "only",
					title: "No fallback",
					detail: "Stop if the selected model cannot run.",
				},
			],
			budget: {
				unit: "question",
				amounts: [0, 0.05, 0.2, 0.5],
				cents: limit.valueAsNumber,
				note: "Estimate for a short reply. Actual charges may vary.",
			},
			preview(rule, cents) {
				if (!planner) return ["Checking prices…", "Your question stays here."];
				const { chosen, reason } = planner(settings(rule, cents), available());
				return [
					chosen
						? chosen.provider +
							" · " +
							chosen.name +
							" · " +
							money(chosen.maxCents)
						: "No eligible model",
					reason,
				];
			},
			save(rule, cents) {
				policy = rule;
				limit.valueAsNumber = cents;
			},
		};
	}
	function render(plan?: Plan, error?: string) {
		const winner = result?.tag ?? plan?.chosen?.tag;
		const catalog = available();
		for (const [i, provider] of providers.entries()) {
			const { tag } = provider;
			const button = get("[data-provider=" + tag + "]");
			const id = selected[tag] ?? provider.initial;
			const offer = catalog.find((m) => m.id === id && m.tag === tag);
			const quote = plan?.prices.find((p) => p.tag === tag);
			const pick = winner === tag;
			const active = policy !== "economy" && primary === tag;
			press(button, active);
			button.dataset.modelId = id;
			button.toggleAttribute("data-quoted", pick && !result);
			button.toggleAttribute("data-routed", pick && !!result);
			const path = get('[data-path="' + i + '"]');
			path.toggleAttribute("data-quoted", pick && !result);
			path.toggleAttribute("data-traced", pick && !!result);
			if (pick) path.parentElement?.append(path);
			const label = offer?.name ?? (pending ? "Checking…" : "Choose model");
			guideElement(button, "[data-vendor]").textContent = label;
			button.title = provider.name + " · " + id;
			guideElement(button, "[data-provider-name]").textContent = endpoints[tag]
				? provider.name + " API"
				: provider.name;
			guideElement(button, "[data-price-label]").textContent =
				pick && result
					? money(result.costCents)
					: quote
						? money(quote.maxCents)
						: "—";
			guideElement(button, "[data-model-status]").textContent = pick
				? result
					? "Answered"
					: connected()
						? "Selected"
						: "Preview"
				: !offer
					? pending
						? "Loading"
						: "Unavailable"
					: hasKey(tag) && !quote
						? "Excluded"
						: connected() && !hasKey(tag)
							? "Add key"
							: !quote
								? "Off"
								: !quote.withinBudget
									? "Over limit"
									: stored(tag) && !keys[tag]
										? "Saved"
										: keys[tag]
											? "Ready"
											: "Choose";
		}
		const chosen = plan?.chosen;
		const title = get("[data-model-winner]");
		title.textContent = result
			? result.provider + " answered · " + result.name
			: chosen
				? chosen.provider +
					" · " +
					chosen.name +
					" · " +
					money(chosen.maxCents) +
					(chosen.maxCents ? " estimated" : "")
				: plan || error
					? "No route selected"
					: "Checking prices…";
		title.title = title.textContent;
		get("[data-model-why]").textContent =
			result?.reason ??
			error ??
			plan?.reason ??
			"Your question stays here until you ask.";
	}
	function draw() {
		try {
			render(planner?.(settings(), available()));
		} catch (error) {
			render(
				undefined,
				error instanceof Error ? error.message : "Check your routes.",
			);
		}
	}
	async function refresh() {
		if (pending) return pending;
		pending = (async () => {
			const gateway = await client();
			planner = gateway.planQuestion;
			draw();
			offers = await gateway.loadOffers();
			fetched = Date.now();
		})();
		try {
			await pending;
		} catch {
			planner = undefined;
		} finally {
			pending = undefined;
			editor.setOffers(offers, false);
			if (planner) draw();
			else render(undefined, "Couldn’t load the gateway. Reload to retry.");
			story.dispatchEvent(new Event("pricesready", { bubbles: true }));
		}
	}
	function update() {
		if (hosted())
			for (const p of providers)
				if (endpoints[p.tag]) {
					delete endpoints[p.tag];
					selected[p.tag] = p.initial;
				}
		for (const preset of presets)
			press(preset, Number(preset.dataset.price) === limit.valueAsNumber);
		if (!pending && Date.now() - fetched > 60000) {
			editor.setOffers(offers, true);
			void refresh();
		}
		draw();
	}
	async function ask(id: string, direct: boolean) {
		const input = settings();
		const allowed: Record<string, string> = {};
		const saved: string[] = [];
		for (const { tag } of input.policy?.routes ?? [])
			if (keys[tag]) allowed[tag] = keys[tag];
			else if (stored(tag)) saved.push(tag);
		const payload = { ...input, keys: allowed };
		result = await budgeted(
			input.cents,
			async () =>
				direct || (!id && Object.keys(endpoints).length)
					? await (await client()).runGateway(payload, fetch, endpoints)
					: await post<Result>("run", {
							id,
							kind: "gateway",
							input: payload,
							...savedAccess(root, saved),
						}),
			(reply) => reply.costCents,
		);
		output.textContent = result.answer;
		if (result.tokens) {
			const usage = document.createElement("p");
			usage.textContent =
				"Tokens · " +
				result.tokens.input +
				" in · " +
				result.tokens.output +
				" out";
			output.append(usage);
		}
		if (result.attempts.length > 1) {
			const receipt = document.createElement("p");
			receipt.textContent = result.attempts
				.map(
					(a) =>
						a.provider +
						" · " +
						a.model +
						(a.status === 200 ? " answered" : " declined"),
				)
				.join(" → ");
			output.append(receipt);
		}
		return [
			"Answer received",
			result.provider +
				" · " +
				result.resolvedModel +
				" · " +
				(result.costCents === 0
					? "Free"
					: money(result.costCents) +
						(result.estimated ? " estimated from usage" : " billed")),
		];
	}
	return {
		update,
		ask,
		open,
		connected,
		clear: editor.clear,
		routing,
		handoff,
		restore,
		reset: () => {
			result = undefined;
		},
	};
}
