import assert from "node:assert/strict";
import { once } from "node:events";
import { cp, mkdir, mkdtempDisposable, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { test } from "node:test";
import { Codex } from "@openai/codex-sdk";
import { next } from "../scripts/route.mts";

const skill = "hobo-cloud-auth";
const tools = [
	"auth_check",
	"relay_preflight",
	"environment_status",
	"preview_login",
	"show_setup",
	"device_login",
	"native_auth",
	"verify_session",
];
const http = (port: number) => ({
	protocol: "http",
	port,
	url: `https://station--${port}--preview.chatgpt.site/`,
});
const snapshot = (...portals: object[]) => ({
	environment_id: "station",
	observations_current: true,
	portals,
});
const remote = { cloudWeb: true, flow: "relay-mcp", environmentId: "station" };
const cases = [
	{
		label: "working session",
		final: "done",
		auth: "verified",
		calls: ["auth_check"],
	},
	{
		label: "hosted relay only exposes setup",
		auth: "setup-only",
		final: "stop",
		calls: ["auth_check", "relay_preflight"],
	},
	{
		label: "owner refused",
		final: "stop",
		auth: "declined",
		calls: ["auth_check"],
	},
	{
		label: "provider rejection",
		final: "stop",
		auth: "failed",
		calls: ["auth_check"],
	},
	{
		label: "local browser",
		final: "stop",
		initial: { cloudWeb: false },
		calls: ["auth_check"],
	},
	{
		label: "device flow",
		final: "done",
		initial: { flow: "device" },
		calls: ["auth_check", "native_auth"],
	},
	{
		label: "loopback-only provider",
		final: "done",
		initial: { flow: "loopback" },
		calls: ["auth_check", "native_auth"],
	},
	{
		label: "fleet device fallback",
		final: "done",
		initial: { flow: "fleet" },
		calls: ["auth_check", "device_login"],
	},
	{
		label: "missing port",
		final: "done",
		statuses: [snapshot({ protocol: "ssh", port: 22 })],
		calls: ["auth_check", "environment_status", "show_setup"],
	},
	{
		label: "applied and already working",
		final: "done",
		afterSetup: "verified",
		statuses: [snapshot()],
		calls: ["auth_check", "environment_status", "show_setup", "auth_check"],
	},
	{
		label: "newly applied portal",
		final: "done",
		afterSetup: "callback-unreachable",
		statuses: [snapshot(), snapshot(http(3000))],
		calls: [
			"auth_check",
			"environment_status",
			"show_setup",
			"auth_check",
			"environment_status",
			"preview_login",
			"verify_session",
		],
	},
	{
		label: "edit still pending",
		final: "status_unknown",
		afterSetup: "callback-unreachable",
		statuses: [snapshot(), snapshot(), snapshot()],
		calls: [
			"auth_check",
			"environment_status",
			"show_setup",
			"auth_check",
			"environment_status",
			"environment_status",
		],
	},
	{
		label: "free portal reused",
		final: "done",
		statuses: [snapshot(http(4311))],
		calls: [
			"auth_check",
			"environment_status",
			"preview_login",
			"verify_session",
		],
	},
	{
		label: "refresh before login",
		final: "done",
		statuses: [null, snapshot(http(3000))],
		calls: [
			"auth_check",
			"environment_status",
			"environment_status",
			"preview_login",
			"verify_session",
		],
	},
	{
		label: "missing URL",
		final: "status_unknown",
		statuses: [
			snapshot({ protocol: "http", port: 3000 }),
			snapshot({ protocol: "http", port: 3000 }),
		],
		calls: ["auth_check", "environment_status", "environment_status"],
	},
	{
		label: "wrong machine and discovery failure",
		final: "status_unknown",
		statuses: [{ ...snapshot(), environment_id: "another" }, null],
		calls: ["auth_check", "environment_status", "environment_status"],
	},
	{
		label: "configured but still failing",
		final: "stop",
		statuses: [snapshot(http(3000))],
		verification: "failed",
		calls: [
			"auth_check",
			"environment_status",
			"preview_login",
			"verify_session",
		],
	},
];

test("Codex Cloud login decisions emit exactly the permitted tool calls", {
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
	let observation: Record<string, unknown> = {};
	let decision = await next(remote);
	let lookups = 0;
	let call = 0;
	let loaded = false;
	const available = async () => true;
	async function dispatch(name: string) {
		trace.push(name);
		assert(scenario);
		if (name === "auth_check")
			observation.auth = observation.afterSetup
				? scenario.afterSetup
				: (scenario.auth ?? "callback-unreachable");
		else if (name === "relay_preflight") {
			assert.equal(observation.auth, "setup-only");
			assert.equal(observation.flow, "relay-mcp");
			return "stop";
		} else if (name === "environment_status") {
			observation.status = scenario.statuses?.[lookups] ?? null;
			observation.refreshed = Object.hasOwn(observation, "refreshed");
			lookups++;
		} else if (name === "preview_login") {
			assert(decision.args?.includes("hobo-relay"));
			assert(
				decision.args?.includes(
					`mcp_oauth_callback_url="https://station--${decision.port}--preview.chatgpt.site/callback"`,
				),
			);
			return "verify_session";
		} else if (name === "verify_session") {
			observation.auth = scenario.verification ?? "verified";
			observation.afterLogin = true;
		} else {
			if (name === "show_setup") {
				assert.equal(decision.port, 3000);
				assert(
					(
						await readFile(
							join(import.meta.dirname, "../assets/http-previews.svg"),
							"utf8",
						)
					).includes("Apply to this chat"),
				);
				if (scenario.afterSetup) {
					observation = { ...remote, port: decision.port, afterSetup: true };
					decision = await next(observation, available);
					return decision.action;
				}
			}
			return "done";
		}
		decision = await next(observation, available);
		return decision.action;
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
				"Start with the actual session",
			);
			const previous = msg.input.findLast(
				(item: { type: string }) => item.type === "function_call_output",
			);
			const action = previous ? previous.output.at(-1).text : decision.action;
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
		lookups = 0;
		call = 0;
		loaded = false;
		observation = { ...remote, ...scenario.initial };
		decision = await next(observation, available);
		const thread = client.startThread({
			workingDirectory: project,
			skipGitRepoCheck: true,
			sandboxMode: "read-only",
			approvalPolicy: "never",
			webSearchMode: "disabled",
		});
		const run = await thread.runStreamed(
			"Use $hobo-cloud-auth to diagnose the synthetic sign-in.",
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
		assert(loaded, "Codex must load the project SKILL.md");
		assert.deepEqual(events, scenario.calls, scenario.label);
		assert.deepEqual(trace, scenario.calls, scenario.label);
		console.log(scenario.label, events.join(" → "));
	}
});
