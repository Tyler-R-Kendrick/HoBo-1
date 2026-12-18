import { Buffer } from "node:buffer";
import { once } from "node:events";
import {
	createServer,
	type IncomingMessage,
	type ServerResponse,
} from "node:http";

const maxBody = 8 * 1024 * 1024;
const model = "Qwen3.5-2B";
const base = "http://inference:18114/v1";

export function modelCatalog(bytes: Buffer) {
	const result = JSON.parse(bytes.toString("utf8"));
	const entry = result?.data?.[0];
	const size = entry?.meta?.n_ctx;
	if (
		!Array.isArray(result?.data) ||
		result.data.length !== 1 ||
		entry?.id !== model ||
		!Number.isSafeInteger(size) ||
		size < 1
	)
		throw new Error("Unexpected llama.cpp model or context size.");
	return JSON.stringify(
		Object.assign(Object.create(null), result, {
			data: [
				Object.assign(Object.create(null), entry, { context_length: size }),
			],
		}),
	);
}

export function completionBody(bytes: Buffer<ArrayBuffer>) {
	if (bytes.length > 16_384) return bytes;
	const body = JSON.parse(bytes.toString("utf8"));
	if (
		!Array.isArray(body?.messages) ||
		body.messages.length !== 2 ||
		!["system", "developer"].includes(body.messages[0]?.role) ||
		body.messages[1]?.role !== "user" ||
		body.tools?.length ||
		body.chat_template_kwargs !== undefined ||
		(body.reasoning_effort &&
			!["none", "minimal", "low"].includes(body.reasoning_effort))
	)
		return bytes;
	body.chat_template_kwargs = { enable_thinking: false };
	return Buffer.from(JSON.stringify(body));
}

async function limited(body: AsyncIterable<Uint8Array>, limit: number) {
	const chunks: Uint8Array[] = [];
	let length = 0;
	for await (const chunk of body) {
		length += chunk.byteLength;
		if (length > limit) throw new RangeError("Request or response too large.");
		chunks.push(chunk);
	}
	return Buffer.concat(chunks);
}

async function dispatch(request: IncomingMessage, reply: ServerResponse) {
	reply.setHeader("connection", "close");
	const discovery = request.method === "GET" && request.url === "/v1/models";
	const chat =
		request.method === "POST" && request.url === "/v1/chat/completions";
	if (!chat && !discovery) return reply.writeHead(404).end();
	const length = Number(request.headers["content-length"] ?? 0);
	if (length > maxBody) return reply.writeHead(413).end();
	if (discovery && (length || request.headers["transfer-encoding"]))
		return reply.writeHead(400).end();
	if (
		chat &&
		(request.headers["content-encoding"] ||
			request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !==
				"application/json")
	)
		return reply.writeHead(415).end();
	const disconnected = new AbortController();
	reply.once("close", () => disconnected.abort());
	const signal = AbortSignal.any([
		disconnected.signal,
		AbortSignal.timeout(discovery ? 5000 : 1_800_000),
	]);
	let status = 502;
	try {
		if (discovery) {
			const response = await fetch(`${base}/models`, {
				signal,
				redirect: "error",
			});
			if (response.status !== 200 || !response.body)
				return reply.writeHead(502).end();
			const catalog = modelCatalog(await limited(response.body, 1_048_576));
			return reply
				.writeHead(200, { "content-type": "application/json" })
				.end(catalog);
		}
		status = 400;
		const body = completionBody(
			await limited(request.iterator({ destroyOnReturn: false }), maxBody),
		);
		status = 502;
		const response = await fetch(`${base}/chat/completions`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body,
			signal,
			redirect: "error",
		});
		reply.writeHead(response.status, {
			"content-type":
				response.headers.get("content-type") ?? "application/json",
		});
		if (!response.body) return reply.end();
		let received = 0;
		for await (const chunk of response.body) {
			received += chunk.byteLength;
			if (received > 64 * 1024 * 1024) return reply.destroy();
			if (!reply.write(chunk)) await once(reply, "drain", { signal });
		}
		return reply.end();
	} catch (error) {
		if (reply.headersSent || reply.destroyed) return reply.destroy();
		if (status === 400 && error instanceof RangeError) status = 413;
		return reply.writeHead(signal.aborted ? 504 : status).end();
	}
}

if (import.meta.main) {
	const server = createServer(
		{ headersTimeout: 10_000, requestTimeout: 30_000 },
		dispatch,
	);
	server.maxConnections = 4;
	server.listen(18114, "0.0.0.0");
}
