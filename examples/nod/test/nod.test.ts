import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import type { Server } from "node:net";
import { assert, expect, it } from "vitest";

import pact from "../contracts/pacts/ingress-to-nod.pact.json" with {
	type: "json",
};
import nod from "../src/bindle.js";
import { createIngress, ready } from "../src/ingress.mts";
import { completionBody, modelCatalog } from "../src/model-api.mts";
import { localNodStatus } from "../src/status.mts";
import { formatLocalNodSupportReport } from "../src/support-report.mts";

it("waits for all eight healthy containers before exposing one local assistant", async () => {
	const path = new URL("../local.compose.json", import.meta.url);
	const { services, networks } = JSON.parse(await readFile(path, "utf8"));
	const publicPorts = [];
	const internet = new Set<string>();
	const reachable = new Set(["ingress"]);
	for (const from of reachable) {
		const service = services[from];
		const definition = nod.resources[from];
		expect(definition?.annotations[0]?.config).toMatchObject({
			runtime: "oci",
			image: service.image,
		});
		expect(service.healthcheck.test[0]).toBe("CMD");
		publicPorts.push(...(service.ports ?? []));
		if (service.network_mode !== "none") {
			for (const name of service.networks) {
				if (!networks[name].internal) internet.add(from);
			}
		}
		const dependencies = nod.edges
			.filter((edge) => edge.from === from)
			.map((edge) => edge.to);
		expect(Object.keys(service.depends_on ?? {}).sort()).toEqual(
			dependencies.sort(),
		);
		for (const to of dependencies) {
			expect(service.depends_on[to].condition).toBe("service_healthy");
			reachable.add(to);
		}
	}
	expect(reachable.size).toBe(8);
	expect(reachable).toEqual(new Set(Object.keys(nod.resources)));
	expect(reachable).toEqual(new Set(Object.keys(services)));
	expect(internet).toEqual(new Set(["ingress"]));
	const port = 4312;
	expect(nod.resources.ingress?.annotations[0]?.config).toMatchObject({
		endpoints: { http: { port, external: true } },
	});
	expect(publicPorts).toEqual([`127.0.0.1:${port}:${port}`]);
	expect(services.server.environment).toMatchObject({
		PORT: String(port),
		NOD_PUBLIC_URL: `http://127.0.0.1:${port}`,
	});
});

async function listen(server: Server) {
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	assert(address instanceof Object);
	return address.port;
}

it("accepts only a direct sign-in challenge through the loopback relay", async () => {
	const [challenge] = pact.interactions;
	assert(challenge);
	const { request, response } = challenge;
	let status = response.status;
	let contentType = response.headers["content-type"];
	await using server = createServer((incoming, outgoing) => {
		outgoing.setHeader("connection", "close");
		if (incoming.url === "/challenge") {
			outgoing.writeHead(response.status, response.headers).end();
			return;
		}
		if (
			incoming.method !== request.method ||
			incoming.url !== request.path ||
			incoming.headers.accept !== request.headers.accept ||
			incoming.headers.authorization ||
			incoming.headers.cookie
		) {
			outgoing.writeHead(400).end();
			return;
		}
		if (status === 302) outgoing.setHeader("location", "/challenge");
		outgoing
			.writeHead(status, { ...response.headers, "content-type": contentType })
			.end(JSON.stringify(response.body));
	});
	await using ingress = createIngress("127.0.0.1", await listen(server));
	const port = await listen(ingress);
	expect(await ready(port)).toBe(true);
	expect(await localNodStatus(port)).toMatchObject({
		status: "ready-for-sign-in",
		reason: "sign-in-challenge",
		ownerAccess: "unverified",
		model: "unverified",
	});
	contentType = "text/html";
	expect(await ready(port)).toBe(false);
	expect(await localNodStatus(port)).toMatchObject({
		status: "degraded",
		reason: "unexpected-session-response",
		model: "unverified",
	});
	contentType = response.headers["content-type"];
	for (status of [200, 302, 403, 500]) expect(await ready(port)).toBe(false);
});

it("reports an unreachable local listener as unknown", async () => {
	const server = createServer();
	const port = await listen(server);
	await server[Symbol.asyncDispose]();
	expect(await localNodStatus(port)).toMatchObject({
		status: "unknown",
		reason: "host-not-reachable",
		ownerAccess: "unverified",
		model: "unverified",
	});
});

it("forwards a streamed event before the upstream ends the response", async () => {
	let finish: (() => void) | undefined;
	await using server = createServer((_incoming, outgoing) => {
		outgoing.writeHead(200, {
			"content-type": "text/event-stream",
			connection: "close",
		});
		outgoing.write("data: first\n\n");
		finish = () => outgoing.end("data: second\n\n");
	});
	await using ingress = createIngress("127.0.0.1", await listen(server));
	const port = await listen(ingress);
	const response = await fetch(`http://127.0.0.1:${port}/events`, {
		signal: AbortSignal.timeout(3000),
	});
	expect(response.headers.get("content-type")).toBe("text/event-stream");
	const reader = response.body?.getReader();
	assert(reader);
	try {
		let first = "";
		while (!first.endsWith("\n\n")) {
			const chunk = await reader.read();
			assert(!chunk.done);
			first += Buffer.from(chunk.value).toString();
		}
		expect(first).toBe("data: first\n\n");
		assert(finish);
		finish();
		let rest = "";
		for (
			let chunk = await reader.read();
			!chunk.done;
			chunk = await reader.read()
		) {
			rest += Buffer.from(chunk.value).toString();
		}
		expect(rest).toBe("data: second\n\n");
	} finally {
		await reader.cancel();
	}
});

it("forwards the WebSocket upgrade and upgraded connection bytes", async () => {
	await using server = createServer();
	server.on("upgrade", (incoming, socket) => {
		const key = incoming.headers["sec-websocket-key"];
		assert(key);
		const accept = createHash("sha1")
			.update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
			.digest("base64");
		socket.write(
			`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
		);
		socket.on("data", (bytes) => socket.write(bytes));
		socket.on("end", () => socket.destroy());
	});
	await using ingress = createIngress("127.0.0.1", await listen(server));
	const port = await listen(ingress);
	const upgrade = request(`http://127.0.0.1:${port}/socket`, {
		headers: {
			connection: "Upgrade",
			upgrade: "websocket",
			"sec-websocket-version": "13",
			"sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
		},
		signal: AbortSignal.timeout(3000),
	});
	const upgraded = once(upgrade, "upgrade");
	upgrade.end();
	const [response, socket] = await upgraded;
	try {
		expect(response.statusCode).toBe(101);
		expect(response.headers["sec-websocket-accept"]).toBe(
			"s3pPLMBiTxaQ9kYGzzhZRbK+xOo=",
		);
		const frame = Buffer.from([0x89, 0x80, 1, 2, 3, 4]);
		const signal = AbortSignal.timeout(3000);
		let echoed = Buffer.alloc(0);
		const responseBytes = (async () => {
			while (echoed.length < frame.length) {
				const [bytes] = await once(socket, "data", { signal });
				echoed = Buffer.concat([echoed, bytes]);
			}
			return echoed;
		})();
		socket.write(frame);
		expect(await responseBytes).toEqual(frame);
	} finally {
		socket.destroy();
	}
});

it("previews only allowlisted fields from the local Nod status", () => {
	const observation = {
		observedAt: "2026-12-16T12:00:00.000Z",
		ownerAccess: "unverified",
		model: "unverified",
		status: "degraded",
		reason: "unexpected-session-response",
		next: "not part of the report",
		owner: "fixture-private-owner",
		contents: "fixture-private-message",
		auth: "fixture-private-access",
		file: "fixture-private-file",
	} as const;
	const report = formatLocalNodSupportReport(observation);
	expect(report).toContain("Reachability: degraded");
	expect(report).toContain("Reason: unexpected-session-response");
	expect(report).toContain("Observed: 2026-12-16T12:00:00.000Z");
	expect(report).toMatch(/Correlation ID: [a-f0-9-]{36}/u);
	expect(report).toMatch(/Expected Nod revision: [a-f0-9]{40}/u);
	expect(report).not.toMatch(/fixture-private|not part of the report/u);
});

it("reports the active llama.cpp context and rejects a missing or mismatched model", () => {
	const model = {
		id: "Qwen3.5-2B",
		meta: { n_ctx: 64_128, n_ctx_train: 262_144 },
	};
	const catalog = (data: object[]) =>
		modelCatalog(Buffer.from(JSON.stringify({ data })));
	expect(JSON.parse(catalog([model]))).toEqual({
		data: [{ ...model, context_length: 64_128 }],
	});
	for (const data of [
		[],
		[model, model],
		[{ ...model, id: "another" }],
		[{ ...model, meta: {} }],
	])
		expect(() => catalog(data)).toThrow(/model or context/u);
});

it("skips thinking on short model checks and preserves tool calls and conversation history byte for byte", () => {
	const messages = [
		{ role: "system", content: "Return JSON" },
		{ role: "user", content: "Résumé" },
	];
	const request = { messages, stream: true };
	expect(
		JSON.parse(completionBody(Buffer.from(JSON.stringify(request))).toString()),
	).toEqual({
		messages,
		stream: true,
		chat_template_kwargs: { enable_thinking: false },
	});
	for (const options of [
		{ tools: [{ type: "function" }] },
		{ messages: [...messages, { role: "assistant", content: "ok" }] },
		{ reasoning_effort: "high" },
		{ chat_template_kwargs: { enable_thinking: true } },
		{ padding: ".".repeat(17_000) },
	]) {
		const body = Buffer.from(JSON.stringify({ ...request, ...options }));
		expect(completionBody(body)).toBe(body);
	}
});
