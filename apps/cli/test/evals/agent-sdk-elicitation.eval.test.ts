import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
	type ElicitationRequest,
	type ElicitationResult,
	type Query,
	query,
	type SDKMessage,
	type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import type { JsonObject } from "../../src/json.js";

const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const TOOL = "mcp__hobo__choose_secret_store";
const TOOL_USE_ID = "toolu_hobo_store_form";
const DONE = "The owner answered the store form.";

const MessagesRequest = z.object({
	stream: z.boolean().optional(),
	tools: z.array(z.object({ name: z.string() }).loose()).optional(),
	messages: z.array(
		z.object({
			role: z.string(),
			content: z.union([
				z.string().transform(() => []),
				z.array(z.object({ type: z.string() }).loose()),
			]),
		}),
	),
});
type MessagesRequest = z.infer<typeof MessagesRequest>;

const ToolResultBlock = z
	.object({
		type: z.literal("tool_result"),
		tool_use_id: z.string(),
		content: z.unknown(),
	})
	.loose();

const StorePicker = z.object({
	type: z.literal("object"),
	properties: z.object({
		store: z.object({
			type: z.literal("string"),
			oneOf: z.array(z.object({ const: z.string(), title: z.string() })),
		}),
	}),
	required: z.array(z.string()),
});

type TextBlock = { type: "text"; text: string };
type ToolUseBlock = {
	type: "tool_use";
	id: string;
	name: string;
	input: { cwd: string; family: "ci" };
};
type Block = TextBlock | ToolUseBlock;

function toolResultOf(request: MessagesRequest) {
	for (const message of request.messages) {
		for (const block of message.content) {
			const parsed = ToolResultBlock.safeParse(block);
			if (parsed.success && parsed.data.tool_use_id === TOOL_USE_ID)
				return parsed.data;
		}
	}
	return undefined;
}

function reply(request: MessagesRequest, project: string): Block[] {
	if (toolResultOf(request) !== undefined)
		return [{ type: "text", text: DONE }];
	if (request.tools?.some((tool) => tool.name === TOOL))
		return [
			{
				type: "tool_use",
				id: TOOL_USE_ID,
				name: TOOL,
				input: { cwd: project, family: "ci" },
			},
		];
	return [{ type: "text", text: "ok" }];
}

function streamed(content: Block[]): string {
	const event = (name: string, data: JsonObject) =>
		`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
	const toolUse = content.some((block) => block.type === "tool_use");
	let body = event("message_start", {
		type: "message_start",
		message: {
			id: "msg_hobo_eval",
			type: "message",
			role: "assistant",
			model: "claude-eval",
			content: [],
			stop_reason: null,
			stop_sequence: null,
			usage: { input_tokens: 1, output_tokens: 1 },
		},
	});
	content.forEach((block, index) => {
		if (block.type === "tool_use") {
			body += event("content_block_start", {
				type: "content_block_start",
				index,
				content_block: { ...block, input: {} },
			});
			body += event("content_block_delta", {
				type: "content_block_delta",
				index,
				delta: {
					type: "input_json_delta",
					partial_json: JSON.stringify(block.input),
				},
			});
		} else {
			body += event("content_block_start", {
				type: "content_block_start",
				index,
				content_block: { type: "text", text: "" },
			});
			body += event("content_block_delta", {
				type: "content_block_delta",
				index,
				delta: { type: "text_delta", text: block.text },
			});
		}
		body += event("content_block_stop", { type: "content_block_stop", index });
	});
	body += event("message_delta", {
		type: "message_delta",
		delta: {
			stop_reason: toolUse ? "tool_use" : "end_turn",
			stop_sequence: null,
		},
		usage: { output_tokens: 1 },
	});
	body += event("message_stop", { type: "message_stop" });
	return body;
}

async function bodyOf(request: IncomingMessage): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const chunk of request) chunks.push(Buffer.from(chunk));
	return Buffer.concat(chunks).toString("utf8");
}

function fakeModel(project: string) {
	const requests: MessagesRequest[] = [];
	const bodies: string[] = [];
	const server = createServer((request, response) => {
		void bodyOf(request).then((raw) => {
			bodies.push(raw);
			const url = new URL(request.url ?? "/", "http://model");
			if (request.method !== "POST" || url.pathname !== "/v1/messages") {
				response.writeHead(404, { "content-type": "application/json" });
				response.end(
					JSON.stringify({
						type: "error",
						error: { type: "not_found_error", message: "not here" },
					}),
				);
				return;
			}
			const parsed = MessagesRequest.parse(JSON.parse(raw));
			requests.push(parsed);
			const content = reply(parsed, project);
			if (parsed.stream === true) {
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(streamed(content));
				return;
			}
			response.writeHead(200, { "content-type": "application/json" });
			response.end(
				JSON.stringify({
					id: "msg_hobo_eval",
					type: "message",
					role: "assistant",
					model: "claude-eval",
					content,
					stop_reason: content.some((block) => block.type === "tool_use")
						? "tool_use"
						: "end_turn",
					stop_sequence: null,
					usage: { input_tokens: 1, output_tokens: 1 },
				}),
			);
		});
	});
	return { server, requests, bodies };
}

const HOST_ENV_KEYS = [
	"PATH",
	"LANG",
	"TERM",
	"SystemRoot",
	"TMPDIR",
	"TEMP",
	"TMP",
];

function hostEnv(home: string, modelUrl: string) {
	const inherited = Object.fromEntries(
		HOST_ENV_KEYS.flatMap((key) => {
			const value = process.env[key];
			return value === undefined ? [] : [[key, value] as const];
		}),
	);
	return {
		...inherited,
		HOME: home,
		ANTHROPIC_BASE_URL: modelUrl,
		ANTHROPIC_API_KEY: "hobo-eval-not-a-key",
		CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
		DISABLE_AUTOUPDATER: "1",
		ENABLE_TOOL_SEARCH: "false",
	};
}

type Answer = (request: ElicitationRequest) => ElicitationResult;

type Run = {
	forms: ElicitationRequest[];
	messages: SDKMessage[];
	toolResult: string;
	modelSaw: string;
	toolAdvertised: boolean[];
};

const fieldsOf = (request: ElicitationRequest | undefined) =>
	Object.keys(request?.requestedSchema?.properties ?? {});

const CLIENT_ID = "user.7f3a9c10-4b2e-4d8a-9c1f-2e3d4c5b6a70";
const ToolListTrace = z.object({
	requests: z.number().int().nonnegative(),
	responses: z.number().int().nonnegative(),
	toolCount: z.number().int().nonnegative().nullable(),
	errorCode: z.number().int().nullable(),
});

describe("the store form through a Claude Agent SDK host", () => {
	let scratch: string;

	beforeAll(() => {
		scratch = mkdtempSync(path.join(tmpdir(), "hobo-agent-sdk-"));
	});

	afterAll(() => {
		rmSync(scratch, { recursive: true, force: true });
	});

	async function run(
		answer: Answer,
		slowStartup = false,
		readinessMs = 120_000,
	): Promise<Run> {
		const home = mkdtempSync(path.join(scratch, "home-"));
		const project = path.join(home, "project");
		const trace = path.join(home, "mcp-wire.json");
		mkdirSync(project);
		execFileSync("git", ["init", "-q", project]);
		const model = fakeModel(project);
		await new Promise<void>((resolve) =>
			model.server.listen(0, "127.0.0.1", resolve),
		);
		const modelUrl = `http://127.0.0.1:${(model.server.address() as AddressInfo).port}`;
		const forms: ElicitationRequest[] = [];
		const messages: SDKMessage[] = [];
		const started = Date.now();
		const readiness = {
			phase: "initializing",
			status: "missing",
			toolsAvailable: false,
			toolPresent: false,
			toolCount: 0,
			qualifiedToolPresent: false,
			suffixToolPresent: false,
			upToolPresent: false,
			captureToolPresent: false,
			polls: 0,
			deadlineExpired: false,
		};
		try {
			const ready = Promise.withResolvers<Query>();
			async function* readyPrompt(): AsyncGenerator<SDKUserMessage> {
				const session = await ready.promise;
				const deadline = Date.now() + readinessMs;
				while (Date.now() < deadline) {
					readiness.phase = "requesting-status";
					let timer: ReturnType<typeof setTimeout> | undefined;
					const statuses = await Promise.race([
						session.mcpServerStatus(),
						new Promise<never>((_, reject) => {
							timer = setTimeout(
								() => {
									readiness.deadlineExpired = true;
									reject(new Error("HoBo MCP readiness deadline expired"));
								},
								Math.max(0, deadline - Date.now()),
							);
						}),
					]).finally(() => clearTimeout(timer));
					const server = statuses.find((entry) => entry.name === "hobo");
					readiness.phase = "waiting-for-tool";
					readiness.status = server?.status ?? "missing";
					readiness.toolsAvailable = server?.tools !== undefined;
					readiness.toolCount = server?.tools?.length ?? 0;
					readiness.qualifiedToolPresent = Boolean(
						server?.tools?.some((tool) => tool.name === TOOL),
					);
					readiness.suffixToolPresent = Boolean(
						server?.tools?.some((tool) =>
							tool.name.endsWith("choose_secret_store"),
						),
					);
					readiness.upToolPresent = Boolean(
						server?.tools?.some((tool) => tool.name === "up"),
					);
					readiness.captureToolPresent = Boolean(
						server?.tools?.some((tool) => tool.name === "capture_secret"),
					);
					readiness.toolPresent = Boolean(
						server?.tools?.some((tool) => tool.name === "choose_secret_store"),
					);
					readiness.polls++;
					if (server?.status === "connected" && readiness.toolPresent) {
						readiness.phase = "prompt-sent";
						yield {
							type: "user",
							message: {
								role: "user",
								content: "Connect the owner's secret store.",
							},
							parent_tool_use_id: null,
							session_id: "",
						};
						return;
					}
					if (
						server &&
						["failed", "disabled", "needs-auth"].includes(server.status)
					)
						throw new Error(`HoBo MCP server is ${server.status}`);
					await new Promise((resolve) => setTimeout(resolve, 200));
				}
				readiness.deadlineExpired = true;
				throw new Error("HoBo MCP readiness deadline expired");
			}
			const session = query({
				prompt: readyPrompt(),
				options: {
					cwd: project,
					env: hostEnv(home, modelUrl),
					settingSources: [],
					strictMcpConfig: true,
					mcpServers: {
						hobo: {
							type: "stdio",
							command: "bash",
							args: [
								"-c",
								`${slowStartup ? "sleep 2; " : ""}cd "$1" && exec node --experimental-strip-types apps/cli/test/support/mcp-tool-list-wire.mts "$2"`,
								"hobo-mcp",
								REPO_ROOT,
								trace,
							],
							env: {
								...hostEnv(home, modelUrl),
								HOBO_HOME: path.join(home, ".hobo"),
							},
						},
					},
					allowedTools: [TOOL],
					onElicitation: async (request) => {
						forms.push(request);
						return answer(request);
					},
				},
			});
			ready.resolve(session);
			for await (const message of session) messages.push(message);
		} catch (error) {
			if (readiness.phase !== "prompt-sent") {
				let wire: z.infer<typeof ToolListTrace> | null = null;
				try {
					const parsed = ToolListTrace.safeParse(
						JSON.parse(readFileSync(trace, "utf8")),
					);
					if (parsed.success) wire = parsed.data;
				} catch {
					wire = null;
				}
				throw new Error(
					`MCP readiness: ${JSON.stringify({ ...readiness, elapsedMs: Date.now() - started, wire })}`,
				);
			}
			throw error;
		} finally {
			await new Promise<void>((resolve) => model.server.close(() => resolve()));
		}
		const answered = model.requests.map(toolResultOf).find(Boolean);
		return {
			forms,
			messages,
			toolResult: JSON.stringify(answered?.content ?? null),
			modelSaw: model.bodies.join("\n"),
			toolAdvertised: model.requests.map((request) =>
				Boolean(request.tools?.some((tool) => tool.name === TOOL)),
			),
		};
	}

	it("shows the owner the store picker and each sign-in form, and hands the agent only a status", async () => {
		const { forms, messages, toolResult, modelSaw, toolAdvertised } = await run(
			(request) => {
				const fields = fieldsOf(request);
				if (fields.includes("store"))
					return { action: "accept", content: { store: "bitwarden" } };
				if (fields.includes("BITWARDEN_SERVER_URL"))
					return { action: "accept", content: {} };
				if (JSON.stringify(request.requestedSchema).includes("client_id"))
					return { action: "accept", content: { value: CLIENT_ID } };
				return { action: "decline" };
			},
			true,
		);

		const [picker, server, clientId, clientSecret] = forms;
		expect(
			forms.length,
			JSON.stringify({
				toolAdvertised,
				messages: messages.map((message) => ({
					type: message.type,
					subtype: "subtype" in message ? message.subtype : undefined,
					mcp:
						message.type === "system" && message.subtype === "init"
							? message.mcp_servers
									.filter((server) => server.name === "hobo")
									.map((server) => server.status)
							: undefined,
				})),
			}),
		).toBeGreaterThanOrEqual(4);
		expect(new Set(forms.map((form) => form.serverName))).toEqual(
			new Set(["hobo"]),
		);
		expect(forms.every((form) => (form.mode ?? "form") === "form")).toBe(true);
		expect(
			StorePicker.parse(picker?.requestedSchema).properties.store.oneOf.map(
				(option) => option.const,
			),
		).toEqual(["infisical", "1password", "bitwarden"]);
		expect(fieldsOf(server)).toEqual(["BWS_SERVER", "BITWARDEN_SERVER_URL"]);
		expect(JSON.stringify(clientId?.requestedSchema)).toContain("client_id");
		expect(JSON.stringify(clientSecret?.requestedSchema)).toContain(
			"client_secret",
		);

		expect(toolResult).toContain("sign-in-needed");
		expect(modelSaw).not.toContain(CLIENT_ID);
		expect(messages.find((message) => message.type === "result")).toMatchObject(
			{ subtype: "success", result: DONE },
		);
	}, 240_000);

	it("returns the owner's cancel of the store picker to the agent", async () => {
		const { forms, toolResult } = await run(() => ({ action: "cancel" }));

		expect(forms).toHaveLength(1);
		expect(fieldsOf(forms[0])).toEqual(["store"]);
		expect(toolResult).toContain("cancel");
	}, 240_000);

	it("reports a bounded readiness deadline when the MCP server is slow", async () => {
		await expect(run(() => ({ action: "cancel" }), true, 500)).rejects.toThrow(
			'"deadlineExpired":true',
		);
	}, 30_000);
});
