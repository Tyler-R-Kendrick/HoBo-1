import type { JsonObject } from "../../../json-inspect.js";

export const providers = [
	{
		tag: "anthropic",
		name: "Anthropic",
		endpoint: "https://api.anthropic.com/v1/messages",
		keys: "https://console.anthropic.com/settings/keys",
		initial: "claude-haiku-5-5",
	},
	{
		tag: "openai",
		name: "OpenAI",
		endpoint: "https://api.openai.com/v1/chat/completions",
		keys: "https://platform.openai.com/api-keys",
		initial: "gpt-4.1-mini",
	},
	{
		tag: "openrouter",
		name: "OpenRouter",
		endpoint: "https://openrouter.ai/api/v1/chat/completions",
		keys: "https://openrouter.ai/settings/keys",
		initial: "google/gemma-4-31b-it:free",
	},
	{
		tag: "vercel",
		name: "Vercel",
		endpoint: "https://ai-gateway.vercel.sh/v1/chat/completions",
		keys: "https://vercel.com/ai-gateway",
		initial: "meta/llama-3.3-70b",
	},
] as const;
export type Provider = (typeof providers)[number];
export const outputTokens = 128;
export const answerAfterThinkingTokens = 1024;
export type Selection = { tag: string; id: string };
export type Offer = Selection & {
	name: string;
	provider: string;
	input: string;
	output: string;
	canonical?: string;
	messagesFields?: JsonObject;
	outputTokens?: number;
};
export const outputLimit = (offer: Offer) => offer.outputTokens ?? outputTokens;
export type Policy = { routes: Selection[] };
export type Question = { prompt: string; preference: "economy" | "quality" };
export type RequestPolicy = Question & { cents: number; policy?: Policy };
export type Endpoints = Record<string, { url: string; model: Offer }>;
export const nativeModels: Offer[] = [
	{
		tag: "anthropic",
		provider: "Anthropic",
		id: "claude-haiku-5-5",
		name: "Claude Haiku 5.5",
		input: "0.1",
		output: "0.5",
		messagesFields: {
			thinking: { type: "disabled" },
			output_config: { effort: "low" },
		},
	},
	{
		tag: "anthropic",
		provider: "Anthropic",
		id: "claude-sonnet-5-5",
		name: "Claude Sonnet 5.5",
		input: "2",
		output: "10",
		messagesFields: {
			thinking: { type: "between_tools" },
			output_config: { effort: "low" },
		},
	},
	{
		tag: "anthropic",
		provider: "Anthropic",
		id: "claude-opus-5-5",
		name: "Claude Opus 5.5",
		input: "4",
		output: "20",
		messagesFields: { output_config: { effort: "low" } },
		outputTokens: answerAfterThinkingTokens,
	},
	{
		tag: "openai",
		provider: "OpenAI",
		id: "gpt-4.1-mini",
		name: "GPT-4.1 mini",
		input: "0.4",
		output: "1.6",
	},
	{
		tag: "openai",
		provider: "OpenAI",
		id: "gpt-4.1-nano",
		name: "GPT-4.1 nano",
		input: "0.1",
		output: "0.4",
	},
	{
		tag: "openai",
		provider: "OpenAI",
		id: "gpt-4.1",
		name: "GPT-4.1",
		input: "2",
		output: "8",
	},
	{
		tag: "openai",
		provider: "OpenAI",
		id: "gpt-4o-mini",
		name: "GPT-4o mini",
		input: "0.15",
		output: "0.6",
	},
];
export const modelId = /^[a-z0-9][a-z0-9._:/-]{0,119}$/iu;
export function customEndpoint(tag: string, value: string) {
	if (tag !== "anthropic" && tag !== "openai")
		throw new Error("Use an official gateway endpoint.");
	const url = URL.parse(value);
	if (
		!url ||
		url.username ||
		url.password ||
		url.search ||
		url.hash ||
		(url.protocol !== "https:" &&
			!(
				url.protocol === "http:" &&
				["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
			))
	)
		throw new Error(
			"Use a trusted HTTPS endpoint or a local server. Leave credentials out of the URL.",
		);
	const path = tag === "anthropic" ? "/messages" : "/chat/completions";
	url.pathname = url.pathname.replace(/\/+$/u, "");
	if (!url.pathname.endsWith(path))
		url.pathname = (url.pathname === "/" ? "/v1" : url.pathname) + path;
	return url.href;
}
