import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import { parseRelayMcpSetupStatus } from "./_generated/cue/ghactions/parse.js";

const Status = z.object({
	ready: z.literal(true),
	subscriptions: z.boolean(),
	engines: z.array(z.object({ id: z.string(), ready: z.boolean() })),
});
const Events = z.object({
	events: z.array(z.unknown()).max(1),
	cursor: z.string().min(1),
});

type ProbeInput = {
	origin: string;
	accountBearer?: string;
	signal?: AbortSignal | undefined;
	fetch?: typeof fetch | undefined;
};

function report<const S extends string>(status: S) {
	return { status } as const;
}

async function readSetup(client: Client, signal: AbortSignal) {
	const name = "relay_setup_status";
	const { tools } = await client.listTools({}, { signal });
	if (
		!tools.some(
			(tool) => tool.name === name && tool.annotations?.readOnlyHint === true,
		)
	)
		return report("missing-read-tools");
	const result = await client.callTool({ name, arguments: {} }, undefined, {
		signal,
	});
	if (result.isError) return report("setup-status-unavailable");
	try {
		const { state, missing, invalid, providable, writable } =
			parseRelayMcpSetupStatus(result.structuredContent);
		if (writable === undefined || !missing || !invalid || !providable)
			return report("setup-status-unavailable");
		const gaps = new Set([...missing, ...invalid]);
		if (
			gaps.size !== missing.length + invalid.length ||
			providable.some((key) => !gaps.has(key)) ||
			new Set(providable).size !== providable.length
		)
			return report("setup-status-unavailable");
		function action() {
			switch (state) {
				case "configured":
					return "retry-readiness";
				case "config-service-denied":
					return "verify-workload-trust";
				case "config-service-unavailable":
					return "retry-config-service";
				case "start-failed":
					return "inspect-startup";
				case "not-configured":
					if (!writable) return "verify-prebuilt-binding";
					if (
						providable?.length &&
						tools.some((tool) => tool.name === "relay_setup_provide")
					)
						return "private-owner-form";
					return "inspect-store";
			}
		}
		return {
			status: "setup",
			state,
			writable,
			missing: missing.length,
			invalid: invalid.length,
			action: action(),
		} as const;
	} catch {
		return report("setup-status-unavailable");
	}
}

export async function diagnoseRelaySetup(
	input: Omit<ProbeInput, "accountBearer">,
) {
	const signal = deadline(input.signal);
	const request = {
		origin: input.origin,
		signal: input.signal,
		fetch: input.fetch,
	};
	const result = await probe(request, readSetup, signal);
	if (result.status === "setup-session-lost" && !signal.aborted)
		return probe(request, readSetup, signal);
	return result;
}

export async function checkRelayMcp(input: ProbeInput) {
	const { status } = await probe(input, async () => report("setup"));
	return status === "setup-session-lost" ? "setup" : status;
}

function deadline(signal?: AbortSignal) {
	return signal
		? AbortSignal.any([signal, AbortSignal.timeout(15000)])
		: AbortSignal.timeout(15000);
}

async function probe<T>(
	input: ProbeInput,
	onSetup: (client: Client, signal: AbortSignal) => Promise<T>,
	signal = deadline(input.signal),
) {
	const client = new Client({ name: "hobo-ci-readiness", version: "1" });
	let http = 0;
	let session: StreamableHTTPClientTransport | undefined;
	try {
		const url = new URL("/mcp", input.origin);
		if (
			input.origin !== url.origin ||
			(url.protocol !== "https:" && url.hostname !== "127.0.0.1")
		)
			return report("invalid-origin");
		const transport = new StreamableHTTPClientTransport(url, {
			fetch: async (target, init) => {
				if (String(target) !== url.href)
					throw new Error("Unexpected relay endpoint");
				const headers = new Headers(init?.headers);
				if (input.accountBearer)
					headers.set("authorization", `Bearer ${input.accountBearer}`);
				const response = await (input.fetch ?? fetch)(target, {
					...init,
					headers,
					redirect: "error",
					signal: init?.signal
						? AbortSignal.any([signal, init.signal])
						: signal,
				});
				if (!response.ok && init?.method === "POST") http = response.status;
				return response;
			},
		});
		signal.throwIfAborted();
		session = transport;
		const connection: Omit<StreamableHTTPClientTransport, "sessionId"> =
			transport;
		await client.connect(connection, { signal });
		const server = client.getServerVersion()?.name;
		if (server === "hobo-ci-relay-setup") return await onSetup(client, signal);
		if (server !== "hobo-ci-relay") return report("unexpected-server");
		if (!input.accountBearer) return report("authentication-required");
		const { tools } = await client.listTools({}, { signal });
		for (const name of ["get_relay_status", "list_events"]) {
			if (
				!tools.some(
					(tool) =>
						tool.name === name && tool.annotations?.readOnlyHint === true,
				)
			)
				return report("missing-read-tools");
		}
		const read = async (
			name: string,
			args: Record<string, string | number>,
		) => {
			const result = await client.callTool(
				{ name, arguments: args },
				undefined,
				{ signal },
			);
			return result.isError ? undefined : result.structuredContent;
		};
		const status = Status.safeParse(await read("get_relay_status", {}));
		if (
			!status.success ||
			!status.data.engines.some(
				(engine) => engine.ready && engine.id === "gh-actions",
			)
		)
			return report("not-ready");
		const first = Events.safeParse(await read("list_events", { limit: 1 }));
		if (
			!first.success ||
			!Events.safeParse(
				await read("list_events", { limit: 1, cursor: first.data.cursor }),
			).success
		)
			return report("events-unavailable");

		return report(
			status.data.subscriptions ? "ready-streaming" : "ready-stateless",
		);
	} catch {
		if (signal.aborted)
			return report(input.signal?.aborted ? "cancelled" : "timeout");
		if (http === 401)
			return report(
				input.accountBearer ? "invalid-credentials" : "authentication-required",
			);
		if (http === 403) return report("forbidden");
		if (http === 404)
			return report(
				client.getServerVersion()?.name === "hobo-ci-relay-setup"
					? "setup-session-lost"
					: "missing-mount",
			);
		if (http === 503) return report("unconfigured");
		return report("unavailable");
	} finally {
		if (session?.sessionId)
			await session.terminateSession().catch(() => undefined);
		await client.close().catch(() => undefined);
	}
}
