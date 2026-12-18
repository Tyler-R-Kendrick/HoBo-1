import {
	isJsonArray,
	isJsonNumber,
	isJsonObject,
	type JsonObject,
	jsonStringField,
	parseJsonTree,
} from "../../json-inspect.js";
import { validBudget } from "./budget.js";
import { edgeFetch } from "./edge/transport.js";
import { providers } from "./gateway/catalog.js";
import {
	type FederatedModels,
	pickInstalled,
	runGateway,
} from "./gateway/index.js";
import { parsePolicy } from "./gateway/policy.js";
import { runSandbox } from "./sandbox/index.js";
import type { Relay } from "./types.js";

export async function digest(value: string) {
	const hash = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(value),
	);
	return Array.from(new Uint8Array(hash), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
}

export function question(body: JsonObject) {
	const preference = body.preference;
	if (preference !== "economy" && preference !== "quality")
		throw new Error("Choose how to route the question.");
	return { preference, prompt: jsonStringField(body, "prompt") ?? "" } as const;
}

export async function runWorkload(
	kind: Relay,
	body: JsonObject,
	send: typeof fetch = fetch,
	federated: FederatedModels = {},
) {
	const cents = body.cents;
	if (kind === "gateway") {
		if (!isJsonNumber(cents)) throw new Error("Enter a price limit.");
		if (!isJsonObject(body.keys) || body.endpoints !== undefined)
			throw new Error("Use keys for official providers only.");
		const keys: Record<string, string> = {};
		for (const { tag } of providers)
			keys[tag] = jsonStringField(body.keys, tag) ?? "";
		return runGateway(
			{
				policy: parsePolicy(body.policy),
				...question(body),
				keys,
				cents: Number(cents),
			},
			send,
			{},
			federated,
		);
	}
	if (!isJsonNumber(cents) || !validBudget(cents))
		throw new Error(
			"Enter a limit from 0 to 100 cents with up to four decimal places.",
		);
	const isolation = body.kind;
	if (isolation !== "container" && isolation !== "vm" && isolation !== "any")
		throw new Error("Choose an isolation type.");
	const keys: Record<string, string> = {};
	for (const provider of ["agent37", "boat", "e2b"]) {
		const key = jsonStringField(body, provider);
		if (key) keys[provider] = key;
	}
	return runSandbox(
		{ kind: isolation, keys, budgetCents: Number(cents) },
		send,
	);
}

export function relay(
	kind: "gateway" | "sandbox",
	id: string,
	verifier: string,
) {
	return {
		async fetch(request: Request) {
			const headers = {
				"Cache-Control": "no-store",
				"X-Content-Type-Options": "nosniff",
			};
			const path = new URL(request.url).pathname;
			if (request.method !== "POST" || !["/health", "/run"].includes(path))
				return new Response(
					"Private HoBo relay. Use the Examples page to send a request.",
					{ status: 404, headers },
				);
			const auth = request.headers.get("Authorization");
			if (
				!auth?.startsWith("Bearer ") ||
				(await digest(auth.slice(7))) !== verifier
			)
				return new Response("Unauthorized", { status: 401, headers });
			if (path === "/health") return Response.json({ kind, id }, { headers });
			try {
				const input = await request.text();
				if (input.length > 8192) throw new Error("Request too large.");
				const body = parseJsonTree(input);
				if (!isJsonObject(body)) throw new Error("Expected a JSON object.");
				if (
					kind === "gateway" &&
					isJsonArray(body.sizes) &&
					body.sizes.every(isJsonNumber)
				) {
					const index = pickInstalled(body.sizes, question(body).preference);
					return Response.json({ index }, { headers });
				}
				if (kind === "sandbox" && body.kind === "isolate") {
					const sales = [12, 18, 9];
					const total = sales.reduce((sum, price) => sum + price, 0);
					return Response.json(
						{
							provider: "cloudflare",
							kind: "isolate",
							output: sales.length + " orders, $" + total + " total",
							id: request.headers.get("cf-ray") || crypto.randomUUID(),
						},
						{ headers },
					);
				}
				return Response.json(await runWorkload(kind, body, edgeFetch), {
					headers,
				});
			} catch (error) {
				return Response.json(
					{
						error:
							error instanceof Error && !(error instanceof SyntaxError)
								? error.message
								: "Invalid request.",
					},
					{ status: 400, headers },
				);
			}
		},
	};
}
