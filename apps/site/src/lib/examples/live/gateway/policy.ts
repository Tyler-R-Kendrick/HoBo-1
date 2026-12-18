import {
	compareProviders,
	parseComparisonRequest,
} from "@hobo/economics-calculator";
import {
	isJsonArray,
	isJsonObject,
	isJsonString,
	type JsonValue,
} from "../../../json-inspect.js";
import { validBudget } from "../budget.js";
import {
	modelId,
	type Offer,
	outputLimit,
	providers,
	type Question,
	type RequestPolicy,
	type Selection,
} from "./catalog.js";

export function checkQuestion({ prompt, preference }: Question) {
	if (!isJsonString(prompt) || !prompt.trim() || prompt.length > 500)
		throw new Error("Write a question of up to 500 characters.");
	if (preference !== "economy" && preference !== "quality")
		throw new Error("Choose a routing policy.");
}
export function parsePolicy(value?: JsonValue) {
	if (value === undefined)
		return { routes: providers.map((p) => ({ tag: p.tag, id: p.initial })) };
	if (
		!isJsonObject(value) ||
		!isJsonArray(value.routes) ||
		value.routes.length > providers.length
	)
		throw new Error("Check your routing policy.");
	const routes: Selection[] = [];
	for (const row of value.routes) {
		if (
			!isJsonObject(row) ||
			!isJsonString(row.tag) ||
			!isJsonString(row.id) ||
			!modelId.test(row.id) ||
			!providers.some((p) => p.tag === row.tag) ||
			routes.some((p) => p.tag === row.tag)
		)
			throw new Error("Choose a valid model for each provider.");
		routes.push({ tag: row.tag, id: row.id });
	}
	if (!routes.length) throw new Error("Choose at least one provider.");
	return { routes };
}
export function checkInput(input: RequestPolicy) {
	checkQuestion(input);
	if (!validBudget(input.cents))
		throw new Error(
			"Choose a limit from 0 to 100 cents with up to four decimal places.",
		);
	return parsePolicy(input.policy);
}
export function planQuestion(request: RequestPolicy, catalog: Offer[]) {
	const { routes: requested } = checkInput(request);
	const offers = requested.flatMap(({ tag, id }) =>
		catalog.filter((o) => o.tag === tag && o.id === id),
	);
	const inputTokens = new TextEncoder().encode(request.prompt).length + 256;
	const rows = offers.flatMap((offer, i) =>
		compareProviders(
			parseComparisonRequest({
				at: Math.floor(Date.now() / 1000),
				budget: (request.cents / 100).toFixed(6),
				usage: [
					{
						dimension: "input",
						unit: "token",
						quantity: String(inputTokens),
					},
					{
						dimension: "output",
						unit: "token",
						quantity: String(outputLimit(offer)),
					},
				],
				offers: [
					{
						id: "model-" + i,
						currency: "USD",
						fixed: "0",
						rates: (["input", "output"] as const).map((dimension) => ({
							dimension,
							unit: "token",
							per: "1000000",
							baseline: "0",
							mode: "graduated",
							settlement: "cash",
							bands: [{ from: "0", price: offer[dimension], flat: "0" }],
						})),
					},
				],
			}),
		),
	);
	const prices = rows.flatMap((row) => {
		const offer = offers[Number(row.id.slice(6))];
		if (!offer || row.status !== "estimated" || !row.cash) return [];

		return [
			{
				...offer,
				withinBudget: row.withinBudget === true,
				maxCents: Number(row.cash) * 100,
			},
		];
	});
	const routes = prices.filter((p) => p.withinBudget);
	if (request.preference === "economy")
		routes.sort((a, b) => a.maxCents - b.maxCents);
	else
		routes.sort(
			(a, b) =>
				requested.findIndex((p) => p.tag === a.tag) -
				requested.findIndex((p) => p.tag === b.tag),
		);
	const chosen = routes[0];
	const first = requested[0];
	const reason = !chosen
		? prices.length
			? "No model fits. Raise your limit or pick a lower-priced model."
			: "No price available. Choose another model or reload the list."
		: request.preference === "economy"
			? "Lowest estimated cost among your choices."
			: first?.tag === chosen.tag
				? "Your preferred model fits the limit."
				: prices.some((p) => p.tag === first?.tag)
					? "Your first choice is over budget. This model fits."
					: "Your first choice is unavailable. This model fits.";
	return { inputTokens, prices, routes, chosen, reason };
}
export type Plan = ReturnType<typeof planQuestion>;
