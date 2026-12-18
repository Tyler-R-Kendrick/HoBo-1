import {
	isJsonArray,
	isJsonNumber,
	isJsonObject,
	isJsonString,
	type JsonValue,
} from "../../../json-inspect.js";
import {
	type Endpoints,
	modelId,
	nativeModels,
	type Offer,
	outputTokens,
	type Provider,
	providers,
} from "./catalog.js";

function rate(amount?: JsonValue) {
	if (!isJsonString(amount) || !/^\d{1,3}(?:\.\d{1,12})?$/u.test(amount))
		return;
	return String(Number((Number(amount) * 1_000_000).toFixed(6)));
}
function model(source: Provider, item: JsonValue): Offer[] {
	if (
		!isJsonObject(item) ||
		!isJsonString(item.id) ||
		!modelId.test(item.id) ||
		!isJsonObject(item.pricing)
	)
		return [];
	const router = source.tag === "openrouter";
	const features = router ? item.architecture : item.modalities;
	if (!isJsonObject(features) || (!router && item.type !== "language"))
		return [];
	const inputTypes = router ? features.input_modalities : features.input;
	const outputTypes = router ? features.output_modalities : features.output;
	const params = item.supported_parameters;
	if (
		!isJsonArray(inputTypes) ||
		!inputTypes.includes("text") ||
		!isJsonArray(outputTypes) ||
		outputTypes.length !== 1 ||
		outputTypes[0] !== "text" ||
		!isJsonArray(params) ||
		!params.includes("max_tokens") ||
		/(:batch|-batch|-fast|:extended)$/u.test(item.id)
	)
		return [];
	const max =
		router && isJsonObject(item.top_provider)
			? item.top_provider.max_completion_tokens
			: item.max_tokens;
	if (isJsonNumber(max) && max < outputTokens) return [];
	const price = item.pricing;
	const input = rate(router ? price.prompt : price.input),
		output = rate(router ? price.completion : price.output);
	if (
		input === undefined ||
		output === undefined ||
		["request", "internal_reasoning"].some(
			(key) => price[key] !== undefined && rate(price[key]) !== "0",
		)
	)
		return [];
	if (
		price.input_cache_read !== undefined &&
		!(Number(rate(price.input_cache_read)) <= Number(input))
	)
		return [];
	if (item.id.endsWith(":free") && (input !== "0" || output !== "0")) return [];
	const name = isJsonString(item.name)
		? item.name.replace(/^.{1,28}: /u, "")
		: item.id;
	return [
		{
			id: item.id,
			tag: source.tag,
			provider: source.name,
			name: name.slice(0, 90),
			input,
			output,
			canonical: isJsonString(item.canonical_slug)
				? item.canonical_slug
				: item.id,
		},
	];
}
async function listed(fetcher: typeof fetch, source: Provider) {
	try {
		const response = await fetcher(
			source.endpoint.replace("/chat/completions", "/models"),
			{
				redirect: "error",
				credentials: "omit",
				cache: "no-store",
				signal: AbortSignal.timeout(10000),
			},
		);
		if (!response.ok) return [];
		const body: JsonValue = await response.json();
		if (!isJsonObject(body) || !isJsonArray(body.data)) return [];
		const list = body.data.flatMap((row) => model(source, row));
		const ids = new Set<string>(),
			repeated = new Set<string>();
		for (const offer of list) {
			if (ids.has(offer.id)) repeated.add(offer.id);
			ids.add(offer.id);
		}
		return list
			.filter((offer) => !repeated.has(offer.id))
			.sort(
				(a, b) =>
					Number(b.id === source.initial) - Number(a.id === source.initial) ||
					a.name.localeCompare(b.name),
			);
	} catch {
		return [];
	}
}
export const offerLifetime = 60_000;
const recent = new WeakMap<
	typeof fetch,
	Map<string, { at: number; list: Promise<Offer[]> }>
>();
function remembered(fetcher: typeof fetch, source: Provider, fresh: boolean) {
	const lists = recent.get(fetcher) ?? new Map();
	recent.set(fetcher, lists);
	const hit = lists.get(source.tag);
	if (!fresh && hit && Date.now() - hit.at < offerLifetime) return hit.list;
	const entry = { at: Date.now(), list: listed(fetcher, source) };
	lists.set(source.tag, entry);
	void entry.list.then((list) => {
		if (!list.length && lists.get(source.tag) === entry)
			lists.delete(source.tag);
	});
	return entry.list;
}
export async function loadOffers(
	fetcher: typeof fetch = fetch,
	tags: string[] = providers.map((p) => p.tag),
	endpoints: Endpoints = {},
	fresh = false,
) {
	const lists = await Promise.all(
		providers.map(async (source) => {
			if (!tags.includes(source.tag)) return [];
			const override = endpoints[source.tag];
			if (override) return [override.model];
			if (source.tag === "openai" || source.tag === "anthropic")
				return nativeModels.filter((m) => m.tag === source.tag);
			return [...(await remembered(fetcher, source, fresh))];
		}),
	);
	return lists.flat();
}
