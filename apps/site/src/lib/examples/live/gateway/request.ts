import {
	isJsonArray,
	isJsonNumber,
	isJsonObject,
	isJsonString,
	type JsonObject,
	type JsonValue,
} from "../../../json-inspect.js";
import {
	customEndpoint,
	type Endpoints,
	type Offer,
	outputLimit,
	providers,
} from "./catalog.js";

type Route = Offer & { maxCents: number };
const uncertain =
	"The provider didn’t confirm the answer. Check usage before trying again.";
function usageCost(usage: JsonObject, route: Route) {
	const raw = usage.input_tokens ?? usage.prompt_tokens;
	const cached = usage.cache_read_input_tokens;
	const input =
		route.tag === "anthropic" && isJsonNumber(raw) && isJsonNumber(cached)
			? raw + cached
			: raw;
	const output = usage.output_tokens ?? usage.completion_tokens;
	const reported =
		route.tag === "openrouter" || route.tag === "vercel"
			? usage.cost
			: undefined;
	const estimated = reported === undefined || reported === null;
	const tokens =
		isJsonNumber(input) &&
		isJsonNumber(output) &&
		Number.isSafeInteger(input) &&
		Number.isSafeInteger(output) &&
		input >= 0 &&
		output >= 0
			? { input, output }
			: null;
	let costCents: number;
	if (estimated) {
		if (!tokens) throw new Error(uncertain);
		costCents =
			(tokens.input * Number(route.input) +
				tokens.output * Number(route.output)) /
			10000;
	} else {
		const dollars =
			isJsonString(reported) && /^\d+(?:\.\d+)?$/u.test(reported)
				? Number(reported)
				: reported;
		if (!isJsonNumber(dollars) || dollars < 0) throw new Error(uncertain);
		costCents = dollars * 100;
	}
	if (!Number.isFinite(costCents) || costCents > route.maxCents + 1e-12)
		throw new Error(
			"Usage exceeded the estimate. Check your provider’s billing.",
		);
	return { costCents, estimated, tokens };
}
function receipt(data: JsonObject, route: Route) {
	const { model, choices, usage, content, stop_reason } = data;
	if (route.tag === "anthropic" && stop_reason === "refusal")
		throw new Error(
			"Claude declined this question. Check usage, then reword it or choose another route.",
		);
	if (!isJsonString(model) || !isJsonObject(usage)) throw new Error(uncertain);
	const valid = [
		route.id,
		route.canonical,
		route.id.replace(/:free$/u, ""),
		route.canonical?.replace(/:free$/u, ""),
	];
	if (route.tag === "vercel")
		valid.push(route.id.slice(route.id.indexOf("/") + 1));
	if (
		!valid.some(
			(id) =>
				id &&
				(id === model ||
					(model.startsWith(id + "-") &&
						/^(?:\d{8}|\d{4}-\d{2}-\d{2})$/u.test(model.slice(id.length + 1)))),
		)
	)
		throw new Error(
			"The returned model differs from your selection. Check usage before retrying.",
		);
	const choice = isJsonArray(choices) ? choices[0] : undefined;
	const answer =
		route.tag === "anthropic" && isJsonArray(content)
			? content
					.flatMap((block) =>
						isJsonObject(block) &&
						block.type === "text" &&
						isJsonString(block.text)
							? [block.text]
							: [],
					)
					.join("\n")
			: isJsonObject(choice) && isJsonObject(choice.message)
				? choice.message.content
				: undefined;
	if (!isJsonString(answer) || !answer.trim())
		throw new Error(
			route.tag === "anthropic" && stop_reason === "max_tokens"
				? "Claude reached the token limit before answering. Check usage, then try a simpler question or another model."
				: uncertain,
		);
	return {
		tag: route.tag,
		model: route.id,
		resolvedModel: model,
		name: route.name,
		provider: route.provider,
		answer,
		...usageCost(usage, route),
		maxCents: route.maxCents,
	};
}
export async function sendQuestion(
	route: Route,
	prompt: string,
	key: string,
	fetcher: typeof fetch,
	endpoints: Endpoints,
	federated = false,
) {
	const source = providers.find((p) => p.tag === route.tag);
	if (!source) throw new Error("Choose a provider.");
	const custom = endpoints[source.tag];
	const url = custom ? customEndpoint(source.tag, custom.url) : source.endpoint;
	const anthropic = source.tag === "anthropic";
	const headers = new Headers({ "Content-Type": "application/json" });
	const keyless =
		custom &&
		key === "local" &&
		["127.0.0.1", "[::1]", "localhost"].includes(new URL(url).hostname);
	if (!keyless) {
		if (anthropic) {
			if (federated) headers.set("Authorization", "Bearer " + key);
			else headers.set("x-api-key", key);
			headers.set("anthropic-version", "2026-10-21");
			if (!custom && globalThis.document)
				headers.set("anthropic-dangerous-direct-browser-access", "true");
		} else headers.set("Authorization", "Bearer " + key);
	}
	const response = await fetcher(url, {
		method: "POST",
		headers,
		credentials: "omit",
		redirect: "error",
		cache: "no-store",
		referrerPolicy: "no-referrer",
		signal: AbortSignal.timeout(60000),
		body: JSON.stringify({
			model: route.id,
			messages: [{ role: "user", content: prompt }],
			...(anthropic && !custom ? route.messagesFields : undefined),
			...(source.tag === "openai" && !custom
				? { max_completion_tokens: outputLimit(route) }
				: { max_tokens: outputLimit(route) }),
			provider:
				source.tag === "openrouter"
					? {
							max_price: {
								prompt: Number(route.input),
								completion: Number(route.output),
								request: 0,
							},
							require_parameters: true,
						}
					: undefined,
		}),
	}).catch(() => {
		throw new Error(
			"Couldn’t confirm a reply from " +
				route.provider +
				". Check access and usage before retrying.",
		);
	});
	const data: JsonValue = await response.json().catch(() => null);
	const status = response.status;
	if (status === 401 || status === 403)
		throw new Error("Check your " + source.name + " key and model access.");
	if (!isJsonObject(data)) throw new Error(uncertain);
	if (
		[404, 429, 503].includes(status) &&
		isJsonObject(data.error) &&
		!data.id &&
		data.usage === undefined &&
		data.choices === undefined &&
		data.content === undefined &&
		(data.error.code === status ||
			isJsonString(data.error.type) ||
			isJsonString(data.error.code))
	)
		return { status };
	if (!response.ok || data.error)
		throw new Error(
			status === 400
				? "Check the selected model and its API endpoint."
				: uncertain,
		);
	return { status, receipt: receipt(data, route) };
}
