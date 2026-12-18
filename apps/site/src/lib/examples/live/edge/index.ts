import {
	isJsonArray,
	isJsonObject,
	isJsonString,
	type JsonObject,
	parseJsonTree,
} from "../../../json-inspect.js";
import { type Deployment, deploymentActions } from "../actions.js";
import { deployNetlify } from "../cloud/netlify.js";
import { deployPreview, requestChallenge } from "./provider.js";
import { custody } from "./receipt.js";
import { edgeFetch } from "./transport.js";

type Environment = {
	receipts: {
		resolve: (reference: "owner://HOBO_RECEIPT_KEY") => Promise<string>;
	};
	ASSETS: { fetch: (request: Request) => Promise<Response> };
};
const allowed = new Set([
	"deploy",
	"challenge",
	"verify",
	"list",
	"claim",
	"access",
	"run",
]);
const response = (payload: JsonObject, status = 200) =>
	Response.json(payload, {
		status,
		headers: {
			"cache-control": "no-store",
			"X-Content-Type-Options": "nosniff",
		},
	});
async function read(request: Request, limit: number) {
	if (!request.body) throw Error("Missing request.");
	const reader = request.body.getReader();
	let n = 0;
	const decoder = new TextDecoder();
	let text = "";
	for (;;) {
		const part = await reader.read();
		if (part.done) return parseJsonTree(text + decoder.decode());
		n += part.value.length;
		if (n > limit) {
			await reader.cancel();
			throw Error("Request too large.");
		}
		text += decoder.decode(part.value, { stream: true });
	}
}

export async function handleLive(
	request: Request,
	secret: string,
	send: typeof fetch = edgeFetch,
) {
	const { origin, pathname } = new URL(request.url);
	const path = pathname.slice("/api/live/".length);
	if (!allowed.has(path)) return response({ error: "Unknown operation." }, 404);
	if (
		request.method !== "POST" ||
		request.headers.get("Origin") !== origin ||
		request.headers.get("X-HoBo-Example") !== "1" ||
		request.headers.get("content-type") !== "application/json"
	)
		return response({ error: "Use the Examples page to continue." }, 403);
	let step = "reading the request";
	try {
		const input = await read(request, path === "deploy" ? 690000 : 140000);
		if (
			!isJsonObject(input) ||
			!isJsonObject(input.body) ||
			!isJsonArray(input.receipts) ||
			input.receipts.length > 8
		)
			throw Error("Invalid request.");
		const body = input.body;
		const scope =
			origin + "|" + (request.headers.get("oai-authenticated-user-id") ?? "");
		const vault = await custody(secret, scope);
		if (path === "challenge") {
			if (body.consent !== true || body.provider !== "cloudflare")
				throw Error("Accept Cloudflare’s terms first.");
			const challenge = await requestChallenge(send).catch(() => {
				throw new Error(
					"Cloudflare did not issue a challenge. Nothing was published.",
				);
			});
			return response({ data: challenge });
		}
		const records = new Map<string, Deployment>();
		for (const token of input.receipts) {
			if (!isJsonString(token)) throw Error("Invalid receipt.");
			const record = await vault.open(token);
			if (record) records.set(record.copy.id, record);
		}
		step = "preparing the example";
		const actions = deploymentActions(
			records,
			async (options) => {
				step = "publishing on " + options.provider;
				if (options.provider === "netlify") return deployNetlify(options, send);
				if (!isJsonObject(input.proof))
					throw Error("Verify with Cloudflare first.");
				return deployPreview(options, input.proof, send);
			},
			send,
		);
		const result = await actions(path, body);
		step = "saving the receipt";
		const data = parseJsonTree(await result.text());
		if (!isJsonObject(data)) throw Error("Invalid provider response.");
		if (path === "list")
			return response({ data, active: Array.from(records.keys()) });
		const record = isJsonString(data.id) ? records.get(data.id) : undefined;
		if ((path === "deploy" || path === "verify") && record)
			return response({ data, receipt: await vault.seal(record) });
		return response({ data }, result.status);
	} catch (error) {
		const detail =
			error instanceof Error &&
			error.constructor === Error &&
			error.message.length < 270 &&
			!/https?:|bearer|token|api[_ -]?key|[a-z0-9_-]{36}/iu.test(error.message)
				? error.message
				: "An error occurred while " +
					step +
					". Check the provider before retrying.";
		return response({ error: detail }, 400);
	}
}
export default {
	async fetch(request: Request, env: Environment) {
		const path = new URL(request.url).pathname;
		if (path.startsWith("/api/live/"))
			return handleLive(
				request,
				await env.receipts.resolve("owner://HOBO_RECEIPT_KEY"),
			);
		return env.ASSETS.fetch(request);
	},
};
