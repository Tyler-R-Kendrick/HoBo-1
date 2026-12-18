import {
	isJsonArray,
	isJsonNumber,
	isJsonObject,
	isJsonString,
	type JsonObject,
	type JsonValue,
} from "../../../json-inspect.js";
import { chooseOffer } from "../budget.js";
import {
	type Endpoints,
	outputTokens,
	type Question,
	type RequestPolicy,
} from "./catalog.js";
import { loadOffers } from "./offers.js";
import { checkInput, checkQuestion, planQuestion } from "./policy.js";
import { sendQuestion } from "./request.js";

export { loadOffers, planQuestion };

const OLLAMA = "http://127.0.0.1:11434";
async function quote(
	input: RequestPolicy,
	fetcher: typeof fetch,
	endpoints: Endpoints = {},
	fresh = false,
) {
	const { routes } = checkInput(input);
	const plan = planQuestion(
		input,
		await loadOffers(
			fetcher,
			routes.map((r) => r.tag),
			endpoints,
			fresh,
		),
	);
	if (!plan.chosen) throw new Error(plan.reason + " No question was sent.");
	return { ...plan, chosen: plan.chosen };
}
export async function priceQuestion(
	input: RequestPolicy,
	fetcher: typeof fetch = fetch,
) {
	const plan = await quote(input, fetcher);
	const { id: model, provider, maxCents } = plan.chosen;
	return { model, provider, maxCents, reason: plan.reason, plan };
}
export type FederatedModels = Partial<
	Record<"anthropic" | "openai", () => Promise<string>>
>;
export async function runGateway(
	input: RequestPolicy & { keys: Record<string, string> },
	fetcher: typeof fetch = fetch,
	endpoints: Endpoints = {},
	federated: FederatedModels = {},
) {
	const { routes } = checkInput(input);
	const exchange = (tag: string) =>
		tag === "openai" || tag === "anthropic" ? federated[tag] : undefined;
	const authorized = routes.filter((r) => input.keys[r.tag] || exchange(r.tag));
	if (!authorized.length) throw new Error("Add a key for a selected provider.");
	for (const route of authorized) {
		if (exchange(route.tag)) {
			if (endpoints[route.tag])
				throw new Error("Workload identity requires the official endpoint.");
			continue;
		}
		const key = input.keys[route.tag];
		if (
			!isJsonString(key) ||
			!/^\S{1,1024}$/u.test(key) ||
			!/^[!-~]+$/u.test(key)
		)
			throw new Error("Check your API key.");
	}
	const plan = await quote(
		{ ...input, policy: { routes: authorized } },
		fetcher,
		endpoints,
		true,
	);
	const attempts: { model: string; provider: string; status: number }[] = [];
	for (const chosen of plan.routes) {
		const issue = exchange(chosen.tag);
		const { status, receipt } = await sendQuestion(
			chosen,
			input.prompt,
			issue ? await issue() : (input.keys[chosen.tag] ?? ""),
			fetcher,
			endpoints,
			Boolean(issue),
		);
		attempts.push({ model: chosen.id, provider: chosen.provider, status });
		if (receipt)
			return {
				...receipt,
				attempts,
				reason:
					attempts.length > 1
						? "The first route declined. HoBo used your next choice."
						: plan.reason,
			};
	}
	throw new Error(
		"No selected provider accepted the request. Check access and rate limits.",
	);
}
async function request(
	fetcher: typeof fetch,
	url: string,
	init: RequestInit = {},
): Promise<JsonObject> {
	const failure =
		"Ollama didn’t answer. Check it’s running with a local model installed.";
	const response = await fetcher(url, {
		...init,
		redirect: "error",
		signal: AbortSignal.timeout(init.method ? 60_000 : 10_000),
	}).catch(() => {
		throw new Error(failure);
	});
	if (!response.ok) throw new Error(failure);
	const body: JsonValue = await response.json().catch(() => null);
	if (!isJsonObject(body)) throw new Error(failure);
	return body;
}

export function pickInstalled(
	sizes: number[],
	preference: Question["preference"],
) {
	if (
		!sizes.length ||
		sizes.length > 128 ||
		sizes.some((n) => !Number.isSafeInteger(n) || n <= 0)
	)
		throw new Error("Check the installed model sizes.");
	const offers = sizes.map((size, i) => ({ id: String(i), size, micros: 0 }));
	offers.sort((a, b) =>
		preference === "economy" ? a.size - b.size : b.size - a.size,
	);
	return Number(chooseOffer(offers, (item) => item.micros, 0, true)?.id);
}

export async function runLocalGateway(
	input: Question,
	fetcher: typeof fetch = fetch,
	choose?: (sizes: number[]) => Promise<number>,
) {
	checkQuestion(input);
	const catalog = OLLAMA + "/api/tags";
	const { models } = await request(fetcher, catalog);
	const installed = (isJsonArray(models) ? models : []).flatMap((model) => {
		if (
			!isJsonObject(model) ||
			!isJsonString(model.model) ||
			!isJsonNumber(model.size) ||
			model.size <= 0 ||
			model.remote_host ||
			model.remote_model ||
			/(?:-|:)cloud(?:$|:)/iu.test(model.model)
		)
			return [];
		return [{ id: model.model, size: model.size, micros: 0 }];
	});
	if (!installed.length)
		throw new Error("Install a local chat model in Ollama first.");
	const small = input.preference === "economy";
	const sizes = installed.map((model) => model.size);
	const index = choose
		? await choose(sizes)
		: pickInstalled(sizes, input.preference);
	if (!installed[index]) throw new Error("The chosen model is unavailable.");
	const { id } = installed[index];
	const result = await request(fetcher, OLLAMA + "/api/generate", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			model: id,
			prompt: input.prompt,
			stream: false,
			options: { num_predict: outputTokens, num_thread: 2 },
		}),
	});
	if (
		result.done !== true ||
		result.model !== id ||
		!isJsonString(result.response) ||
		!result.response.trim()
	)
		throw new Error(
			"Ollama didn’t return a completed answer from the selected model.",
		);
	return {
		model: id,
		answer: result.response,
		maxCents: 0,
		costCents: 0,
		reason: small
			? "Smallest model installed in Ollama."
			: "Largest model installed in Ollama.",
	};
}
