import { z } from "zod";

export const production = "https://hobo-ci.vercel.app";
export const revisionPattern = /^[0-9a-f]{40}$/;
const names = z
	.array(z.string().regex(/^(HOBO_CI_[A-Z0-9_]{1,90}|CRON_SECRET)$/))
	.max(128);
const health = z.object({
	ok: z.literal(true),
	commit: z.string().regex(revisionPattern),
});
const gaps = z.object({ missing: names, invalid: names });
const readiness = z.object({
	ready: z.boolean(),
	state: z.string().optional(),
	missing: names.optional(),
	invalid: names.optional(),
});
const setup = gaps.extend({ writable: z.boolean() });
const rpc = z.object({
	jsonrpc: z.literal("2.0"),
	id: z.number(),
	result: z.object({
		tools: z.array(z.object({ name: z.string() })).optional(),
		structuredContent: setup.optional(),
		isError: z.boolean().optional(),
	}),
});
export type Observation = {
	commit: string;
	ready: boolean;
	missing: string[];
	invalid: string[];
	writer: boolean | null;
	verifiedAt: number;
};
export class Fault extends Error {
	declare readonly code: string;
	constructor(code: string) {
		super(code);
		this.code = code;
	}
}
async function read(response: Response) {
	if (response.redirected || !response.body)
		throw new Fault("RELAY_RESPONSE_INVALID");
	let size = 0;
	const decoder = new TextDecoder();
	let raw = "";
	for await (const part of response.body) {
		size += part.length;
		if (size > 131072) throw new Fault("RELAY_RESPONSE_INVALID");
		raw += decoder.decode(part, { stream: true });
	}
	return raw + decoder.decode();
}
function options(signal: AbortSignal) {
	return {
		signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
		cache: "no-store",
		redirect: "error",
	} as const;
}
async function setupStatus(send: typeof fetch, signal: AbortSignal) {
	let session: string | undefined;
	async function call(id: number | undefined, method: string, params: object) {
		const res = await send(production + "/mcp", {
			...options(signal),
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Accept: "application/json, text/event-stream",
				"MCP-Protocol-Version": "2025-06-18",
				...(session ? { "Mcp-Session-Id": session } : {}),
			},
			body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
		});
		if (!res.ok) throw new Fault("RELAY_SETUP_UNAVAILABLE");
		if (method === "initialize")
			session = res.headers.get("mcp-session-id") ?? undefined;
		if (id === undefined) {
			await res.body?.cancel();
			return;
		}
		const body = await read(res);
		const event = body.split(/\r?\n/).find((s) => s.startsWith("data:"));
		const frame = rpc.parse(JSON.parse(event ? event.slice(5) : body));
		if (frame.id !== id || frame.result.isError)
			throw new Fault("RELAY_SETUP_INVALID");
		return frame.result;
	}
	await call(1, "initialize", {
		protocolVersion: "2025-06-18",
		clientInfo: { name: "codex-recovery", version: "1" },
		capabilities: {},
	});
	try {
		await call(undefined, "notifications/initialized", {});
		const tools = await call(2, "tools/list", {});
		if (!tools?.tools?.some((t) => t.name === "relay_setup_status"))
			throw new Fault("RELAY_SETUP_UNAVAILABLE");
		return setup.parse(
			(
				await call(3, "tools/call", {
					name: "relay_setup_status",
					arguments: {},
				})
			)?.structuredContent,
		);
	} finally {
		if (session)
			await send(production + "/mcp", {
				...options(signal),
				method: "DELETE",
				headers: {
					"Mcp-Session-Id": session,
					"MCP-Protocol-Version": "2025-06-18",
				},
			})
				.then((r) => r.body?.cancel())
				.catch(() => {});
	}
}
function same(a: string[], b: string[]) {
	return [...a].sort().join(",") === [...b].sort().join(",");
}
export async function observe(
	signal: AbortSignal,
	send: typeof fetch = fetch,
): Promise<Observation> {
	try {
		const [live, ready] = await Promise.all(
			["/healthz", "/readyz"].map((path) =>
				send(production + path, options(signal)),
			),
		);
		if (!live?.ok || !ready || ![200, 503].includes(ready.status))
			throw new Fault("RELAY_UNAVAILABLE");
		const { commit } = health.parse(JSON.parse(await read(live)));
		const state = readiness.parse(JSON.parse(await read(ready)));
		if (state.ready !== ready.ok) throw new Fault("RELAY_CONFLICT");
		let writer: boolean | null = null;
		if (!state.ready) {
			if (state.state !== "not-configured")
				throw new Fault("RELAY_UNAVAILABLE");
			const entries = gaps.parse(state);
			const other = await setupStatus(send, signal).catch(() => undefined);
			if (other) {
				if (
					!same(other.missing, entries.missing) ||
					!same(other.invalid, entries.invalid)
				)
					throw new Fault("RELAY_CONFLICT");
				writer = other.writable;
			}
		}
		const missing = state.missing ?? [],
			invalid = state.invalid ?? [];
		const keys = [...missing, ...invalid];
		if (new Set(keys).size !== keys.length || state.ready !== !keys.length)
			throw new Fault("RELAY_CONFLICT");
		return {
			commit,
			ready: state.ready,
			writer,
			missing,
			invalid,
			verifiedAt: Date.now(),
		};
	} catch (error) {
		if (signal.aborted) throw new Fault("CANCELLED");
		if (error instanceof Fault) throw error;
		throw new Fault(
			error instanceof z.ZodError || error instanceof SyntaxError
				? "RELAY_RESPONSE_INVALID"
				: "RELAY_UNAVAILABLE",
		);
	}
}
