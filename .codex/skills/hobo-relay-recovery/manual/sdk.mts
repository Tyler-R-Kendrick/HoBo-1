import assert from "node:assert/strict";
import { once } from "node:events";
import { cp, mkdir, mkdtempDisposable } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { test } from "node:test";
import { Codex } from "@openai/codex-sdk";
import { journal, type Result, recovery } from "../scripts/recover.mts";

const skill = "hobo-relay-recovery";
const tools = ["recover_relay", "login", "deploy", "secret_input"];
const revision = "c".repeat(40);
const cases = [
	{
		label: "configured",
		final: "ready",
		calls: ["recover_relay"],
		expected: [],
	},
	{
		label: "missing_session",
		final: "waiting",
		calls: ["recover_relay"],
		expected: ["probe"],
	},
	{
		label: "restored",
		final: "ready",
		calls: ["recover_relay"],
		expected: ["probe", "repair", "probe", "deploy"],
	},
	{
		label: "unconfirmed",
		final: "reconcile",
		calls: ["recover_relay"],
		expected: ["probe", "repair", "probe", "deploy"],
	},
];
test("Codex recovery skill and controller emit exactly the permitted tool calls", {
	timeout: 180_000,
}, async () => {
	await using home = await mkdtempDisposable(join(tmpdir(), "hobo-sdk-"));
	const project = join(home.path, "checkout");
	const directory = join(project, ".codex", "skills", skill);
	await mkdir(directory, { recursive: true });
	await cp(
		join(import.meta.dirname, "../SKILL.md"),
		join(directory, "SKILL.md"),
	);
	await mkdir(join(project, ".git"));
	await mkdir(join(home.path, "codex"));
	const trace: string[] = [];
	let scenario = cases[0];

	let call = 0;
	let loaded = false;
	let actions: string[] = [];
	async function dispatch(name: string) {
		trace.push(name);
		assert.equal(name, "recover_relay");
		assert(scenario);
		const config = scenario;
		let filled = false,
			ok = config.label === "configured";
		const log = journal(join(home.path, config.label));
		const t = recovery({
			revision,
			log,
			inspect: async () => ({
				commit: revision,
				ready: ok,
				writer: false,
				missing: ok ? [] : ["HOBO_CI_CONFIG_JSON"],
				invalid: [],
				verifiedAt: Date.now(),
			}),
			run: async (mode, _, start): Promise<Result> => {
				actions.push(mode);
				const session = config.label !== "missing_session";
				if (mode !== "probe") start();
				if (mode === "repair") filled = true;
				if (mode === "deploy") ok = config.label === "restored";
				return {
					session,
					missing: filled ? [] : ["HOBO_CI_CONFIG_JSON"],
					invalid: [],
					code: "HOBO_CI_RELAY_CONFIG_INCOMPLETE",
					status:
						mode === "deploy"
							? ok
								? "deployed"
								: "uncertain"
							: filled
								? "ready"
								: "blocked",
				};
			},
		});
		await t.check();
		t.close();
		return t.view().phase;
	}
	let failure: unknown;
	await using server = createServer(async (req, res) => {
		try {
			const body = await text(req);
			const msg = body ? JSON.parse(body) : {};
			if (req.url === "/mcp") {
				if (req.method !== "POST" || msg.id === undefined) {
					res.writeHead(req.method === "POST" ? 202 : 405).end();
					return;
				}
				let result: object;
				if (msg.method === "initialize")
					result = {
						protocolVersion: msg.params.protocolVersion,
						capabilities: { tools: {} },
						serverInfo: { name: "manual", version: "1" },
					};
				else if (msg.method === "tools/list")
					result = {
						tools: tools.map((name) => ({
							name,
							description: "Read a synthetic observation",
							annotations: {
								readOnlyHint: true,
								openWorldHint: false,
								destructiveHint: false,
							},
							inputSchema: { type: "object", properties: {} },
						})),
					};
				else {
					assert.equal(msg.method, "tools/call");
					const action = await dispatch(msg.params.name);
					result = { content: [{ type: "text", text: action }] };
				}
				res
					.writeHead(200, { "content-type": "application/json" })
					.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
				return;
			}
			if (req.url !== "/responses") {
				res.writeHead(404).end();
				return;
			}
			loaded ||= JSON.stringify(msg.input).includes(
				"Start with the actual release",
			);
			const previous = msg.input.findLast(
				(item: { type: string }) => item.type === "function_call_output",
			);
			const action = previous ? previous.output.at(-1).text : "recover_relay";
			assert(++call <= 8, "unbounded tool loop");
			const item = tools.includes(action)
				? {
						type: "function_call",
						id: "fc_" + call,
						call_id: "call_" + call,
						namespace: "mcp__manual",
						name: action,
						arguments: "{}",
					}
				: {
						type: "message",
						id: "msg_" + call,
						role: "assistant",
						content: [{ type: "output_text", text: action }],
					};
			const response = {
				id: "resp_" + call,
				status: "completed",
				usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
			};
			res.writeHead(200, { "content-type": "text/event-stream" });
			for (const event of [
				{ type: "response.created", response: { id: response.id } },
				{ type: "response.output_item.done", item },
				{ type: "response.completed", response },
			])
				res.write("data: " + JSON.stringify(event) + "\n\n");
			res.end();
		} catch (error) {
			failure = error;
			res.writeHead(400).end();
		}
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	assert(address instanceof Object);
	const url = "http://127.0.0.1:" + address.port;
	const client = new Codex({
		codexPathOverride: "codex",
		env: {
			PATH: process.env.PATH ?? "",
			HOME: home.path,
			CODEX_HOME: join(home.path, "codex"),
		},
		config: {
			model_provider: "fixture",
			model_providers: {
				fixture: {
					name: "fixture",
					base_url: url,
					wire_api: "responses",
					requires_openai_auth: false,
				},
			},
			mcp_servers: { manual: { url: url + "/mcp" } },
		},
	});
	for (scenario of cases) {
		trace.length = 0;

		actions = [];
		call = 0;
		loaded = false;
		const thread = client.startThread({
			workingDirectory: project,
			skipGitRepoCheck: true,
			sandboxMode: "read-only",
			approvalPolicy: "never",
			webSearchMode: "disabled",
		});
		const run = await thread.runStreamed(
			"Use $hobo-relay-recovery on this simulated deployment.",
			{ signal: AbortSignal.timeout(25000) },
		);
		const events: string[] = [];
		const answers: string[] = [];
		let completed = 0;
		for await (const event of run.events) {
			if (failure) throw failure;
			if (event.type === "turn.failed") assert.fail(event.error.message);
			if (event.type === "turn.completed") completed++;
			if (event.type !== "item.completed") continue;
			if (event.item.type === "mcp_tool_call") {
				assert.equal(event.item.server, "manual");
				assert.equal(event.item.status, "completed");
				events.push(event.item.tool);
			} else if (event.item.type === "agent_message")
				answers.push(event.item.text);
			else if (
				event.item.type === "command_execution" ||
				event.item.type === "file_change"
			)
				assert.fail("Unexpected tool execution");
		}
		assert.equal(completed, 1);
		assert.deepEqual(answers, [scenario.final], scenario.label);
		assert.deepEqual(actions, scenario.expected);
		assert(loaded, "Codex must load the project SKILL.md");
		assert.deepEqual(events, scenario.calls, scenario.label);
		assert.deepEqual(trace, scenario.calls, scenario.label);
		console.log(scenario.label, events.join(" → "));
	}
});
