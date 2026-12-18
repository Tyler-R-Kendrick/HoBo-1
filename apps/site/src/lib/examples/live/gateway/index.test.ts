import { describe, expect, it, vi } from "vitest";
import { digest, relay } from "../worker.js";
import { customEndpoint, providers } from "./catalog.js";
import {
	loadOffers,
	priceQuestion,
	runGateway,
	runLocalGateway,
} from "./index.js";
import { offerLifetime } from "./offers.js";

const input = {
	prompt: "Name a fruit.",
	preference: "quality",
	cents: 0.2,
} as const;
const [anthropic, openai, router, vercel] = providers;
const keys = {
	anthropic: "first-example",
	openai: "second-example",
	openrouter: "router-example",
	vercel: "vercel-example",
};
const claude = { tag: "anthropic", id: anthropic.initial };
const gpt = { tag: "openai", id: openai.initial };
const catalog = (id: string, free = false) => ({
	id,
	name: id,
	supported_parameters: ["max_tokens"],
	type: "language",
	modalities: { input: ["text"], output: ["text"] },
	architecture: { input_modalities: ["text"], output_modalities: ["text"] },
	pricing: free
		? { prompt: "0", completion: "0" }
		: { input: "0.0000007", output: "0.0000007" },
});
const answer = (model: string) => ({
	model,
	choices: [{ message: { content: "Pear" } }],
	usage: { prompt_tokens: 12, completion_tokens: 2 },
});
const message = {
	model: "claude-haiku-5-5",
	content: [{ type: "text", text: "Pear" }],
	usage: { input_tokens: 15, output_tokens: 3 },
};
function service(...replies: Response[]) {
	const lookups: Request[] = [],
		posts: Request[] = [];
	const fetcher: typeof fetch = async (url, init) => {
		const req = new Request(url, init);
		if (req.method === "GET") {
			lookups.push(req);
			if (req.url === "https://openrouter.ai/api/v1/models")
				return Response.json({ data: [catalog(router.initial, true)] });
			if (req.url === "https://ai-gateway.vercel.sh/v1/models")
				return Response.json({ data: [catalog(vercel.initial)] });
			throw new Error("Unexpected catalog.");
		}
		posts.push(req);
		const reply = replies.shift();
		if (!reply) throw new Error("No reply.");
		return reply;
	};
	return { lookups, posts, fetcher };
}
describe("HoBo model and provider routing", () => {
	it.each([
		[0, "OpenRouter"],
		[0.008, "OpenRouter"],
		[0.01, "Anthropic"],
	] as const)(
		"estimates within %s cents without sending keys or a prompt",
		async (cents, provider) => {
			const api = service();
			expect(
				(await priceQuestion({ ...input, cents }, api.fetcher)).provider,
			).toBe(provider);
			expect(api.posts).toHaveLength(0);
			expect(api.lookups).toHaveLength(2);
			for (const req of api.lookups) {
				expect(req.headers.has("authorization")).toBe(false);
				expect(req.headers.has("x-api-key")).toBe(false);
				expect(req.body).toBeNull();
				expect(req.redirect).toBe("error");
				expect(req.credentials).toBe("omit");
			}
		},
	);
	it("prices UTF-8 input and reserves 128 output tokens at fractional cents", async () => {
		const limited = {
			...input,
			policy: { routes: [claude] },
			prompt: "🍐",
			cents: 0.009,
		};
		const { plan, maxCents } = await priceQuestion(limited);
		expect(plan.inputTokens).toBe(260);
		expect(maxCents).toBeCloseTo(0.009);
		await expect(priceQuestion({ ...limited, cents: 0.0089 })).rejects.toThrow(
			/No model fits/,
		);
	});
	it("uses the chosen Anthropic model and the native Messages wire format", async () => {
		const api = service(Response.json(message));
		const result = await runGateway(
			{ ...input, keys: { anthropic: keys.anthropic } },
			api.fetcher,
		);
		expect(api.lookups).toHaveLength(0);
		const req = api.posts[0];
		expect(req?.url).toBe("https://api.anthropic.com/v1/messages");
		expect(req?.headers.get("x-api-key")).toBe(keys.anthropic);
		expect(req?.headers.get("anthropic-version")).toBe("2026-10-21");
		expect(req?.headers.has("authorization")).toBe(false);
		expect(await req?.json()).toEqual({
			model: anthropic.initial,
			messages: [{ role: "user", content: input.prompt }],
			thinking: { type: "disabled" },
			output_config: { effort: "low" },
			max_tokens: 128,
		});
		expect(result).toMatchObject({
			answer: "Pear",
			model: anthropic.initial,
			provider: "Anthropic",
			estimated: true,
			costCents: 0.0003,
		});
	});
	it("keeps each current Claude model's thinking within the short answer limit", async () => {
		for (const [id, fields] of [
			[
				"claude-sonnet-5-5",
				{
					thinking: { type: "between_tools" },
					output_config: { effort: "low" },
					max_tokens: 128,
				},
			],
			[
				"claude-opus-5-5",
				{ output_config: { effort: "low" }, max_tokens: 1024 },
			],
		] as const) {
			const api = service(Response.json({ ...message, model: id }));
			await runGateway(
				{
					...input,
					cents: 5,
					keys: { anthropic: keys.anthropic },
					policy: { routes: [{ tag: "anthropic", id }] },
				},
				api.fetcher,
			);
			expect(await api.posts[0]?.json()).toMatchObject(fields);
		}
	});
	it("reserves Opus 5.5's larger output limit in its cost estimate", async () => {
		const opus = {
			...input,
			policy: { routes: [{ tag: "anthropic", id: "claude-opus-5-5" }] },
		};
		const { maxCents } = await priceQuestion({ ...opus, cents: 2.16 });
		expect(maxCents).toBeCloseTo(2.1556);
		await expect(priceQuestion({ ...opus, cents: 2.15 })).rejects.toThrow(
			/No model fits/,
		);
	});
	it("reports a Claude refusal or an answer cut off by the token limit", async () => {
		for (const [reply, error] of [
			[{ ...message, content: [], stop_reason: "refusal" }, /declined/],
			[
				{
					...message,
					content: [{ type: "thinking", thinking: "" }],
					stop_reason: "max_tokens",
				},
				/token limit/,
			],
		] as const) {
			const api = service(Response.json(reply));
			await expect(
				runGateway(
					{ ...input, keys: { anthropic: keys.anthropic } },
					api.fetcher,
				),
			).rejects.toThrow(error);
		}
	});
	it("uses a selected non-default OpenAI model with no gateway requests", async () => {
		const api = service(Response.json(answer("gpt-4.1-nano-2025-04-14")));
		const result = await runGateway(
			{
				...input,
				policy: { routes: [{ tag: "openai", id: "gpt-4.1-nano" }] },
				keys,
			},
			api.fetcher,
		);
		expect(api.lookups).toHaveLength(0);
		const req = api.posts[0];
		expect(req?.url).toBe("https://api.openai.com/v1/chat/completions");
		expect(req?.headers.get("authorization")).toBe("Bearer " + keys.openai);
		expect(req?.headers.has("x-api-key")).toBe(false);
		expect(await req?.json()).toEqual({
			model: "gpt-4.1-nano",
			max_completion_tokens: 128,
			messages: [{ role: "user", content: input.prompt }],
		});
		expect(result).toMatchObject({
			answer: "Pear",
			provider: "OpenAI",
			estimated: true,
		});
	});
	it.each([router, vercel])(
		"connects to $name with its own price source, model ID and credential",
		async (source) => {
			const api = service(
				Response.json({ ...answer(source.initial), usage: { cost: 0 } }),
			);
			const result = await runGateway(
				{ ...input, keys: { [source.tag]: keys[source.tag] } },
				api.fetcher,
			);
			expect(api.lookups).toHaveLength(1);
			const req = api.posts[0];
			expect(req?.url).toBe(source.endpoint);
			expect(req?.headers.get("authorization")).toBe(
				"Bearer " + keys[source.tag],
			);
			expect(req?.redirect).toBe("error");
			const body = await req?.json();
			expect(body).toMatchObject({ model: source.initial, max_tokens: 128 });
			if (source.tag === "vercel") expect(body).not.toHaveProperty("provider");
			else
				expect(body.provider.max_price).toEqual({
					prompt: 0,
					completion: 0,
					request: 0,
				});
			expect(result).toMatchObject({
				provider: source.name,
				answer: "Pear",
				costCents: 0,
				estimated: false,
			});
		},
	);
	it("routes by price only across selected, connected providers", async () => {
		const api = service(Response.json(message));
		const result = await runGateway(
			{
				...input,
				preference: "economy",
				keys: { anthropic: keys.anthropic, openai: keys.openai },
			},
			api.fetcher,
		);
		expect(result.provider).toBe("Anthropic");
		expect(api.posts).toHaveLength(1);
		expect(api.lookups).toHaveLength(0);
	});
	it("keeps credentials scoped when a preferred provider explicitly declines", async () => {
		const api = service(
			Response.json({ error: { type: "rate_limit_error" } }, { status: 429 }),
			Response.json(answer(openai.initial)),
		);
		const result = await runGateway(
			{ ...input, keys, policy: { routes: [claude, gpt] } },
			api.fetcher,
		);
		expect(result.attempts.map((a) => a.status)).toEqual([429, 200]);
		expect(api.posts.map((r) => r.url)).toEqual([
			anthropic.endpoint,
			openai.endpoint,
		]);
		expect(
			api.posts.map((r) => [
				r.headers.get("x-api-key"),
				r.headers.get("authorization"),
			]),
		).toEqual([
			[keys.anthropic, null],
			[null, "Bearer " + keys.openai],
		]);
	});
	it("never repeats ambiguous or potentially billable requests", async () => {
		for (const response of [
			Response.json({}, { status: 401 }),
			Response.json(
				{ error: { code: 429 }, usage: { cost: 0 } },
				{ status: 429 },
			),
			Response.json({ ...message, model: "another-model" }),
			Response.json({
				...message,
				usage: { input_tokens: 999999, output_tokens: 3 },
			}),
			new Response(""),
			undefined,
		]) {
			const api = response ? service(response) : service();
			await expect(
				runGateway(
					{ ...input, keys, policy: { routes: [claude, gpt] } },
					api.fetcher,
				),
			).rejects.toThrow();
			expect(api.posts).toHaveLength(1);
		}
	});
	it("rejects missing credentials, invalid combinations and budget violations before generation", async () => {
		const api = service();
		for (const change of [
			{ cents: 0.001 },
			{ cents: -1 },
			{ cents: 0.12345 },
			{ prompt: "" },
			{ keys: { openai: "secret" } },
			{ policy: { routes: [] } },
			{ policy: { routes: [{ tag: "unknown", id: "x" }] } },
			{ policy: { routes: [{ tag: "anthropic", id: openai.initial }] } },
			{ policy: { routes: [claude, claude] } },
		]) {
			await expect(
				runGateway(
					{ ...input, keys, policy: { routes: [claude] }, ...change },
					api.fetcher,
				),
			).rejects.toThrow();
		}
		expect(api.posts).toHaveLength(0);
	});
	it("excludes duplicate, incompatible and unpriced models", async () => {
		const item = catalog(router.initial, true);
		const list = await loadOffers(
			async () =>
				Response.json({
					data: [
						item,
						item,
						{
							...item,
							id: "audio",
							architecture: { output_modalities: ["audio"] },
						},
						{ ...item, id: "missing", pricing: {} },
						{ ...item, id: "batch:batch" },
						{
							...item,
							id: "charges",
							pricing: { prompt: "0", completion: "0", request: "0.01" },
						},
					],
				}),
			["openrouter"],
		);
		expect(list).toEqual([]);
	});
	it("reuses a fetched model list for one minute, never an empty one", async () => {
		vi.useFakeTimers();
		try {
			let gets = 0;
			let up = false;
			const fetcher = async () => {
				gets++;
				return up
					? Response.json({ data: [catalog(router.initial, true)] })
					: new Response(null, { status: 503 });
			};
			expect(await loadOffers(fetcher, ["openrouter"])).toEqual([]);
			up = true;
			const first = await loadOffers(fetcher, ["openrouter"]);
			expect(first.map((o) => o.id)).toEqual([router.initial]);
			expect(await loadOffers(fetcher, ["openrouter"])).toEqual(first);
			expect(gets).toBe(2);
			vi.advanceTimersByTime(offerLifetime);
			await loadOffers(fetcher, ["openrouter"]);
			expect(gets).toBe(3);
		} finally {
			vi.useRealTimers();
		}
	});
	it("prices a sent question from a fresh model list, not a reused one", async () => {
		const api = service(
			Response.json({ ...answer(vercel.initial), usage: { cost: 0 } }),
		);
		const only = { ...input, keys: { vercel: keys.vercel } };
		await loadOffers(api.fetcher, ["vercel"]);
		await runGateway(only, api.fetcher);
		expect(api.lookups).toHaveLength(2);
	});
	it("restricts custom endpoints to explicit local or HTTPS browser connections", () => {
		expect(customEndpoint("openai", "http://127.0.0.1:11434/v1")).toBe(
			"http://127.0.0.1:11434/v1/chat/completions",
		);
		expect(customEndpoint("anthropic", "https://example.com/v1/messages")).toBe(
			"https://example.com/v1/messages",
		);
		for (const url of [
			"http://example.org",
			"https://secret@example.org",
			"https://example.org?key=secret",
			"file:///tmp/server",
		])
			expect(() => customEndpoint("openai", url)).toThrow();
		expect(() => customEndpoint("vercel", "https://example.org")).toThrow();
	});
	it("applies identical limits and fixed destinations at an authenticated relay", async () => {
		const api = service(Response.json(message));
		const worker = relay("gateway", "id", await digest("test-secret"));
		vi.stubGlobal("fetch", api.fetcher);
		try {
			const send = (changes: Record<string, number | string>) =>
				worker.fetch(
					new Request("https://relay.example/run", {
						method: "POST",
						headers: { Authorization: "Bearer test-secret" },
						body: JSON.stringify({
							...input,
							keys,
							policy: { routes: [claude] },
							...changes,
						}),
					}),
				);
			expect((await send({ cents: 0.001 })).status).toBe(400);
			expect((await send({ endpoints: "https://example.org" })).status).toBe(
				400,
			);
			expect(api.posts).toHaveLength(0);
			expect(await (await send({})).json()).toMatchObject({
				provider: "Anthropic",
				answer: "Pear",
			});
			expect(api.posts[0]?.url).toBe(anthropic.endpoint);
		} finally {
			vi.unstubAllGlobals();
		}
	});
});
describe("Local Ollama request contract", () => {
	it.each([
		["economy", "small"],
		["quality", "large"],
	] as const)(
		"routes %s to installed model size",
		async (preference, model) => {
			const calls: Request[] = [];
			const result = await runLocalGateway(
				{ prompt: input.prompt, preference },
				async (url, init) => {
					calls.push(new Request(url, init));
					if (calls.length === 1)
						return Response.json({
							models: [
								{ model: "small", size: 123 },
								{ model: "large", size: 987 },
								{ model: "remote:cloud", size: 1 },
								{ model: "remote", size: 1345, remote_host: "cloud" },
							],
						});
					return Response.json({ model, response: "Banana", done: true });
				},
			);
			expect(calls.map((call) => call.url)).toEqual([
				"http://127.0.0.1:11434/api/tags",
				"http://127.0.0.1:11434/api/generate",
			]);
			expect(await calls[1]?.json()).toMatchObject({
				model,
				prompt: input.prompt,
				stream: false,
				options: { num_predict: 128 },
			});
			expect(result).toMatchObject({ answer: "Banana", model, costCents: 0 });
		},
	);
});
