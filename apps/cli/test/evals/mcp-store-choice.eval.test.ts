import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { createHoboMcpServer, createSecretCaptureApp } from "@hobo/mcp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createComposedHoboCli } from "../../src/cli.js";
import type { JsonObject } from "../../src/json.js";
import {
	createInfisicalCaptureConnector,
	RELAY_SECRET_CAPTURE_SPECS,
} from "../../src/mcp-secret-capture.js";
import {
	createMcpStdioSession,
	localOperatorAuth,
	serveMcpStdio,
} from "../../src/mcp-stdio.js";
import {
	CHOOSE_SECRET_STORE_TOOL,
	createStoreChoiceApp,
	parseStoreChoice,
	STORE_CHOICE_RESOURCE_URI,
	StoreChoiceInvalid,
	SUBMIT_STORE_CHOICE_TOOL,
} from "../../src/mcp-store-choice.js";
import type {
	OwnerSessionState,
	OwnerStoreSessions,
} from "../../src/owner-store-session.js";

const message = z.record(z.string(), z.json());
type Message = z.infer<typeof message>;

const PRIVATE = "synthetic-private-owner-coordinate";
const VAULT_ID = "abcdefghijklmnopqrstuvwxyz";
const CONNECT_HOST = "https://connect.synthetic-private.example";
const APPS = {
	extensions: {
		"io.modelcontextprotocol/ui": {
			mimeTypes: ["text/html;profile=mcp-app"],
		},
	},
};

const toolResult = z.object({
	content: z.array(z.object({ type: z.literal("text"), text: z.string() })),
	structuredContent: message.optional(),
	isError: z.boolean().optional(),
	_meta: message.optional(),
});
const toolsSchema = z.object({
	tools: z.array(z.object({ name: z.string(), _meta: message.optional() })),
});
const elicitSchema = z.object({
	message: z.string(),
	requestedSchema: z.object({
		properties: z.record(
			z.string(),
			z.object({
				enum: z.array(z.string()).optional(),
				oneOf: z
					.array(z.object({ const: z.string(), title: z.string() }))
					.optional(),
				format: z.string().optional(),
			}),
		),
	}),
});

function fakeSessions(
	outcome: OwnerSessionState = { status: "established", store: "Infisical" },
) {
	const established = new Map<string, OwnerSessionState>();
	const establish = vi.fn(async (cwd: string) => {
		if (outcome.status === "established") established.set(cwd, outcome);
		return outcome;
	});
	const sessions: OwnerStoreSessions = {
		establish,
		status(cwd) {
			const held = established.get(cwd);
			return held?.status === "established"
				? { established: true, store: held.store }
				: { established: false };
		},
		credentials: () => ({
			resolve: async () => {
				throw new Error("not used");
			},
		}),
		agentVault: () => undefined,
		close: async () => established.clear(),
	};
	return { sessions, establish };
}

function connect(
	capabilities: JsonObject,
	options: {
		readonly saved?: Record<string, string>;
		readonly sessions?: OwnerStoreSessions;
		readonly failWrites?: boolean;
	} = {},
) {
	const input = new PassThrough();
	const output = new PassThrough();
	const saved = { ...options.saved };
	const locatorFor = vi.fn(() => ({
		assertCurrent: () => {},
		onOwnerChoice: () => {},
		selectionRevision: () => 0,
		read: async () => ({ ...saved }),
		write: async (values: Record<string, string>) => {
			if (options.failWrites === true)
				throw new Error(`cannot write ${PRIVATE}`);
			for (const key of Object.keys(saved)) delete saved[key];
			Object.assign(saved, values);
		},
	}));
	const session = createMcpStdioSession(
		createSecretCaptureApp({
			specs: RELAY_SECRET_CAPTURE_SPECS,
			connector: createInfisicalCaptureConnector({ projectDir: "/synthetic" }),
		}),
		createStoreChoiceApp({
			cwd: "/synthetic/project",
			locatorFor,
			...(options.sessions !== undefined
				? { sessions: options.sessions }
				: undefined),
		}),
	);
	const serving = serveMcpStdio({
		server: createHoboMcpServer({ cli: createComposedHoboCli() }),
		auth: localOperatorAuth({}),
		input,
		output,
		session,
		formDeadlineMs: 2_000,
	});
	let trace = "";
	let buffer = "";
	let nextId = 0;
	const inbox: Message[] = [];
	const waiters: (() => void)[] = [];
	output.on("data", (chunk: Buffer) => {
		trace += chunk.toString();
		buffer += chunk.toString();
		let newline = buffer.indexOf("\n");
		while (newline !== -1) {
			inbox.push(message.parse(JSON.parse(buffer.slice(0, newline))));
			buffer = buffer.slice(newline + 1);
			newline = buffer.indexOf("\n");
		}
		for (const wake of waiters.splice(0)) wake();
	});
	const next = async (match: (m: Message) => boolean): Promise<Message> => {
		for (;;) {
			const at = inbox.findIndex(match);
			const [found] = at === -1 ? [] : inbox.splice(at, 1);
			if (found !== undefined) return found;
			await new Promise<void>((resolve) => waiters.push(resolve));
		}
	};
	const send = (value: Message) => input.write(`${JSON.stringify(value)}\n`);
	const call = (method: string, params: JsonObject = {}) => {
		nextId += 1;
		const id = nextId;
		send({ jsonrpc: "2.0", id, method, params });
		return id;
	};
	const answer = (id: number) =>
		next((m) => m.id === id && m.method === undefined);
	const rpc = (method: string, params: JsonObject = {}) =>
		answer(call(method, params));
	const elicitation = () => next((m) => m.method === "elicitation/create");
	const reply = (request: Message, result: JsonObject) =>
		send({ jsonrpc: "2.0", id: request.id ?? null, result });
	return {
		saved,
		locatorFor,
		trace: () => trace,
		call,
		answer,
		rpc,
		elicitation,
		reply,
		next,
		init: () =>
			rpc("initialize", {
				protocolVersion: "2025-06-18",
				capabilities: { ...capabilities, syntheticPrivateField: PRIVATE },
			}),
		choose: (args: JsonObject = {}) =>
			call("tools/call", {
				name: CHOOSE_SECRET_STORE_TOOL,
				arguments: { family: "cd", ...args },
			}),
		async close() {
			input.end();
			await serving;
		},
	};
}

function agentVisible(text: string, stderr: string) {
	for (const secret of [PRIVATE, VAULT_ID, CONNECT_HOST]) {
		expect(text).not.toContain(secret);
		expect(stderr).not.toContain(secret);
	}
}

const stderrSpy = () => {
	const spy = vi.spyOn(process.stderr, "write");
	spy.mockImplementation(() => true);
	return () => JSON.stringify(spy.mock.calls);
};

afterEach(() => vi.restoreAllMocks());

describe("EVAL choose_secret_store: a private owner ceremony", () => {
	it.each([
		["no advertised form", {}],
		["URL elicitation only", { elicitation: { url: {} } }],
	])(
		"refuses with %s, collecting and saving nothing",
		async (_label, capabilities) => {
			const stderr = stderrSpy();
			const { sessions, establish } = fakeSessions();
			const client = connect(capabilities, { sessions });
			try {
				await client.init();
				const tools = toolsSchema
					.parse((await client.rpc("tools/list")).result)
					.tools.map((tool) => tool.name);
				expect(tools).toContain(CHOOSE_SECRET_STORE_TOOL);
				expect(tools).not.toContain(SUBMIT_STORE_CHOICE_TOOL);
				const choice = toolResult.parse(
					(
						await client.answer(
							client.choose({
								INFISICAL_PROJECT_ID: PRIVATE,
								store: "infisical",
							}),
						)
					).result,
				);
				expect(choice).toMatchObject({
					isError: true,
					structuredContent: {
						status: "secure-form-unavailable",
						reason: "no-private-owner-form",
					},
				});
				const submitted = toolResult.parse(
					(
						await client.rpc("tools/call", {
							name: SUBMIT_STORE_CHOICE_TOOL,
							arguments: { store: "infisical", INFISICAL_PROJECT_ID: PRIVATE },
						})
					).result,
				);
				expect(submitted.structuredContent).toMatchObject({
					status: "secure-form-unavailable",
				});
				expect(
					JSON.stringify(await client.rpc("resources/list")),
				).not.toContain(STORE_CHOICE_RESOURCE_URI);
				expect(client.saved).toEqual({});
				expect(establish).not.toHaveBeenCalled();
				expect(client.trace()).not.toContain("elicitation/create");
				agentVisible(client.trace(), stderr());
			} finally {
				await client.close();
			}
		},
	);

	it("asks the store alone, then only its own fields, saves them to the owner's locator and establishes the session", async () => {
		const stderr = stderrSpy();
		const { sessions, establish } = fakeSessions();
		const client = connect({ elicitation: { form: {} } }, { sessions });
		try {
			await client.init();
			const pending = client.choose({ cwd: "/synthetic/project" });
			const first = await client.elicitation();
			const picker = elicitSchema.parse(first.params);
			expect(Object.keys(picker.requestedSchema.properties)).toEqual(["store"]);
			expect(picker.requestedSchema.properties.store?.oneOf).toEqual([
				{ const: "infisical", title: "Infisical" },
				{ const: "1password", title: "1Password" },
				{ const: "bitwarden", title: "Bitwarden" },
			]);
			client.reply(first, {
				action: "accept",
				content: { store: "infisical" },
			});
			const second = await client.elicitation();
			const fields = elicitSchema.parse(second.params);
			expect(Object.keys(fields.requestedSchema.properties)).toEqual([
				"INFISICAL_PROJECT_ID",
			]);
			for (const [name, field] of Object.entries(
				fields.requestedSchema.properties,
			)) {
				expect(name).not.toMatch(/TOKEN|SECRET|PASSWORD|KEY$/u);
				expect(field.format).not.toBe("password");
			}
			client.reply(second, {
				action: "accept",
				content: { INFISICAL_PROJECT_ID: PRIVATE },
			});
			const done = toolResult.parse((await client.answer(pending)).result);
			expect(done.isError).toBeUndefined();
			expect(done.structuredContent).toEqual({
				status: "established",
			});
			expect(done.content[0]?.text).toMatch(/the selected store/u);
			expect(client.saved).toEqual({
				HOBO_SECRET_STORE: "infisical",
				INFISICAL_PROJECT_ID: PRIVATE,
			});
			expect(client.locatorFor).toHaveBeenCalledWith(
				"/synthetic/project",
				"cd",
			);
			expect(establish).toHaveBeenCalledWith("/synthetic/project", "cd");

			const reused = toolResult.parse(
				(await client.answer(client.choose({ cwd: "/synthetic/project" })))
					.result,
			);
			expect(reused.structuredContent).toEqual({
				status: "established",
			});
			expect(establish).toHaveBeenCalledTimes(1);
			agentVisible(client.trace(), stderr());
		} finally {
			await client.close();
		}
	});

	it("signs in to a store already chosen for the project without asking again", async () => {
		const stderr = stderrSpy();
		const { sessions, establish } = fakeSessions({
			status: "sign-in-needed",
			store: "1Password",
			code: "HOBO_OWNER_SIGN_IN",
		});
		const client = connect(
			{ elicitation: {} },
			{
				saved: { HOBO_SECRET_STORE: "1password", OP_VAULT_ID: VAULT_ID },
				sessions,
			},
		);
		try {
			await client.init();
			const done = toolResult.parse(
				(await client.answer(client.choose())).result,
			);
			expect(done).toMatchObject({
				isError: true,
				structuredContent: {
					status: "sign-in-needed",
					code: "HOBO_OWNER_SIGN_IN",
				},
			});
			expect(establish).toHaveBeenCalledTimes(1);
			expect(client.trace()).not.toContain("elicitation/create");
			agentVisible(client.trace(), stderr());
		} finally {
			await client.close();
		}
	});

	it("says why a store sign-in was refused, without any credential", async () => {
		const stderr = stderrSpy();
		const { sessions } = fakeSessions({
			status: "sign-in-needed",
			store: "Bitwarden",
			code: "HOBO_CI_BITWARDEN_API",
			reason: "Bitwarden refused listing projects (HTTP 404).",
		});
		const client = connect(
			{ elicitation: {} },
			{ saved: { HOBO_SECRET_STORE: "bitwarden" }, sessions },
		);
		try {
			await client.init();
			const done = toolResult.parse(
				(await client.answer(client.choose())).result,
			);
			expect(done).toMatchObject({
				isError: true,
				structuredContent: {
					status: "sign-in-needed",
					code: "HOBO_CI_BITWARDEN_API",
					reason: "the store refused listing projects (HTTP 404).",
				},
			});
			expect(JSON.stringify(done)).toContain("listing projects (HTTP 404)");
			expect(JSON.stringify(done)).not.toContain("Bitwarden");
			agentVisible(client.trace(), stderr());
		} finally {
			await client.close();
		}
	});

	it("asks again on reselect and keeps the 1Password fields out of every result", async () => {
		const stderr = stderrSpy();
		const { sessions } = fakeSessions({
			status: "established",
			store: "1Password",
		});
		const client = connect(
			{ elicitation: {} },
			{ saved: { HOBO_SECRET_STORE: "bitwarden" }, sessions },
		);
		try {
			await client.init();
			const pending = client.choose({ reselect: true });
			client.reply(await client.elicitation(), {
				action: "accept",
				content: { store: "1password" },
			});
			const second = await client.elicitation();
			expect(
				Object.keys(
					elicitSchema.parse(second.params).requestedSchema.properties,
				),
			).toEqual(["OP_VAULT_ID", "OP_CONNECT_HOST"]);
			client.reply(second, {
				action: "accept",
				content: { OP_VAULT_ID: VAULT_ID, OP_CONNECT_HOST: CONNECT_HOST },
			});
			const done = toolResult.parse((await client.answer(pending)).result);
			expect(done.structuredContent).toEqual({
				status: "established",
			});
			expect(client.saved).toEqual({
				HOBO_SECRET_STORE: "1password",
				OP_VAULT_ID: VAULT_ID,
				OP_CONNECT_HOST: CONNECT_HOST,
			});
			agentVisible(client.trace(), stderr());
		} finally {
			await client.close();
		}
	});

	it("records nothing when the owner declines or answers outside the rules", async () => {
		const stderr = stderrSpy();
		const { sessions, establish } = fakeSessions();
		const client = connect({ elicitation: {} }, { sessions });
		try {
			await client.init();
			const declined = client.choose();
			client.reply(await client.elicitation(), { action: "decline" });
			expect(
				toolResult.parse((await client.answer(declined)).result)
					.structuredContent,
			).toEqual({ status: "decline" });

			const invalid = client.choose();
			client.reply(await client.elicitation(), {
				action: "accept",
				content: { store: "1password" },
			});
			client.reply(await client.elicitation(), {
				action: "accept",
				content: { OP_VAULT_ID: PRIVATE },
			});
			const refused = toolResult.parse((await client.answer(invalid)).result);
			expect(refused).toMatchObject({
				isError: true,
				structuredContent: { status: "invalid" },
			});
			expect(client.saved).toEqual({});
			expect(establish).not.toHaveBeenCalled();
			agentVisible(client.trace(), stderr());
		} finally {
			await client.close();
		}
	});

	it("says nothing about the owner's settings when they cannot be saved", async () => {
		const stderr = stderrSpy();
		const { sessions } = fakeSessions();
		const client = connect({ elicitation: {} }, { sessions, failWrites: true });
		try {
			await client.init();
			const pending = client.choose();
			client.reply(await client.elicitation(), {
				action: "accept",
				content: { store: "infisical" },
			});
			client.reply(await client.elicitation(), {
				action: "accept",
				content: { INFISICAL_PROJECT_ID: PRIVATE },
			});
			const done = toolResult.parse((await client.answer(pending)).result);
			expect(done).toMatchObject({
				isError: true,
				structuredContent: { status: "unavailable" },
			});
			agentVisible(client.trace(), stderr());
		} finally {
			await client.close();
		}
	});

	it("shows HoBo's widget where the host renders MCP Apps, and records only what the widget submits after the ceremony opened", async () => {
		const stderr = stderrSpy();
		const { sessions, establish } = fakeSessions();
		const client = connect(APPS, { sessions });
		try {
			await client.init();
			const tools = toolsSchema.parse(
				(await client.rpc("tools/list")).result,
			).tools;
			const submit = tools.find(
				(tool) => tool.name === SUBMIT_STORE_CHOICE_TOOL,
			);
			expect(submit?._meta).toMatchObject({ ui: { visibility: ["app"] } });
			expect(
				tools.find((tool) => tool.name === CHOOSE_SECRET_STORE_TOOL)?._meta,
			).toMatchObject({ ui: { resourceUri: STORE_CHOICE_RESOURCE_URI } });

			const early = toolResult.parse(
				(
					await client.rpc("tools/call", {
						name: SUBMIT_STORE_CHOICE_TOOL,
						arguments: { store: "infisical", INFISICAL_PROJECT_ID: PRIVATE },
					})
				).result,
			);
			expect(early.structuredContent).toMatchObject({
				status: "secure-form-unavailable",
			});
			expect(client.saved).toEqual({});

			const shown = toolResult.parse(
				(await client.answer(client.choose())).result,
			);
			expect(shown.structuredContent).toEqual({ status: "shown" });
			const choiceTicket = z.string().parse(shown._meta?.hoboChoiceTicket);
			expect(shown._meta).toMatchObject({
				"ui/resourceUri": STORE_CHOICE_RESOURCE_URI,
				hoboChoiceTicket: choiceTicket,
			});
			expect(JSON.stringify(shown.content)).not.toContain(choiceTicket);
			expect(JSON.stringify(shown.structuredContent)).not.toContain(
				choiceTicket,
			);
			expect(JSON.stringify(shown.content)).not.toContain("hoboChoiceTicket");
			expect(JSON.stringify(shown.structuredContent)).not.toContain(
				"hoboChoiceTicket",
			);
			const page = z
				.object({ contents: z.array(z.object({ text: z.string() })) })
				.parse(
					(
						await client.rpc("resources/read", {
							uri: STORE_CHOICE_RESOURCE_URI,
						})
					).result,
				);
			expect(page.contents[0]?.text).toContain(SUBMIT_STORE_CHOICE_TOOL);
			expect(page.contents[0]?.text).not.toContain(choiceTicket);

			const guessed = toolResult.parse(
				(
					await client.rpc("tools/call", {
						name: SUBMIT_STORE_CHOICE_TOOL,
						arguments: {
							store: "infisical",
							INFISICAL_PROJECT_ID: PRIVATE,
							choiceTicket: "agent-guessed",
						},
					})
				).result,
			);
			expect(guessed.structuredContent).toMatchObject({
				status: "secure-form-unavailable",
			});
			expect(client.saved).toEqual({});

			const recorded = toolResult.parse(
				(
					await client.rpc("tools/call", {
						name: SUBMIT_STORE_CHOICE_TOOL,
						arguments: {
							store: "infisical",
							INFISICAL_PROJECT_ID: PRIVATE,
							choiceTicket,
						},
					})
				).result,
			);
			expect(recorded.structuredContent).toEqual({
				status: "established",
			});
			expect(client.saved).toEqual({
				HOBO_SECRET_STORE: "infisical",
				INFISICAL_PROJECT_ID: PRIVATE,
			});
			expect(establish).toHaveBeenCalledTimes(1);

			const replayed = toolResult.parse(
				(
					await client.rpc("tools/call", {
						name: SUBMIT_STORE_CHOICE_TOOL,
						arguments: { store: "bitwarden", choiceTicket },
					})
				).result,
			);
			expect(replayed.structuredContent).toMatchObject({
				status: "secure-form-unavailable",
			});
			expect(client.saved.HOBO_SECRET_STORE).toBe("infisical");
			agentVisible(client.trace(), stderr());
		} finally {
			await client.close();
		}
	});
});

const relayToolResultSchema = z.object({
	content: z.array(z.object({ text: z.string() })),
	structuredContent: message.optional(),
	isError: z.boolean().optional(),
	_meta: message.optional(),
});
const relayToolsSchema = z.object({
	tools: z.array(z.object({ name: z.string(), _meta: message.optional() })),
});
const relayElicitSchema = z.object({
	message: z.string(),
	requestedSchema: z.object({
		properties: z.record(
			z.string(),
			z.object({
				enum: z.array(z.string()).optional(),
				oneOf: z
					.array(z.object({ const: z.string(), title: z.string() }))
					.optional(),
				format: z.string().optional(),
			}),
		),
	}),
});
const relayResourceSchema = z.object({
	contents: z.array(z.object({ text: z.string() })),
});
const relayToolResult = (m: Message) => relayToolResultSchema.parse(m.result);

function connectRelay(capabilities: JsonObject) {
	const toServer = new PassThrough();
	const fromServer = new PassThrough();
	const saved = new Map<string, string>();
	const session = createMcpStdioSession(
		createSecretCaptureApp({
			specs: RELAY_SECRET_CAPTURE_SPECS,
			connector: createInfisicalCaptureConnector({
				projectDir: mkdtempSync(path.join(tmpdir(), "hobo-store-choice-")),
			}),
		}),
		createStoreChoiceApp({
			cwd: "/box/project",
			locatorFor: () => ({
				assertCurrent: () => {},
				onOwnerChoice: () => {},
				selectionRevision: () => 0,
				read: async () => Object.fromEntries(saved),
				write: async (values) => {
					saved.clear();
					for (const [k, v] of Object.entries(values)) saved.set(k, v);
				},
			}),
		}),
	);
	const serving = serveMcpStdio({
		server: createHoboMcpServer({ cli: createComposedHoboCli() }),
		auth: localOperatorAuth({}),
		input: toServer,
		output: fromServer,
		session,
	});
	const inbox: Message[] = [];
	const waiters: (() => void)[] = [];
	let buffer = "";
	fromServer.on("data", (chunk: Buffer) => {
		buffer += chunk.toString();
		let nl = buffer.indexOf("\n");
		while (nl !== -1) {
			inbox.push(message.parse(JSON.parse(buffer.slice(0, nl))));
			buffer = buffer.slice(nl + 1);
			nl = buffer.indexOf("\n");
		}
		for (const wake of waiters.splice(0)) wake();
	});
	const next = async (match: (m: Message) => boolean): Promise<Message> => {
		for (;;) {
			const at = inbox.findIndex(match);
			const [found] = at === -1 ? [] : inbox.splice(at, 1);
			if (found !== undefined) return found;
			await new Promise<void>((resolve) => waiters.push(resolve));
		}
	};
	let id = 0;
	const send = (m: Message) => toServer.write(`${JSON.stringify(m)}\n`);
	const call = (method: string, params: JsonObject) => {
		id += 1;
		const mine = id;
		send({ jsonrpc: "2.0", id: mine, method, params });
		return mine;
	};
	const answer = (mine: number) =>
		next((m) => m.id === mine && m.method === undefined);
	return {
		saved,
		next,
		send,
		call,
		answer,
		rpc: (method: string, params: JsonObject = {}) =>
			answer(call(method, params)),
		init: () =>
			answer(
				call("initialize", { protocolVersion: "2025-06-18", capabilities }),
			),
		async close() {
			toServer.end();
			await serving;
		},
	};
}

describe("EVAL store choice over MCP: a picker the owner can answer", () => {
	it("elicits a form of the three stores with no secret field, and saves the answer", async () => {
		const client = connectRelay({ elicitation: {} });
		await client.init();
		const names = relayToolsSchema
			.parse((await client.rpc("tools/list")).result)
			.tools.map((t) => t.name);
		expect(names).toContain(CHOOSE_SECRET_STORE_TOOL);

		const pending = client.call("tools/call", {
			name: CHOOSE_SECRET_STORE_TOOL,
			arguments: { family: "cd" },
		});
		const elicit = await client.next((m) => m.method === "elicitation/create");
		const params = relayElicitSchema.parse(elicit.params);
		expect(
			params.requestedSchema.properties.store?.oneOf?.map((o) => o.title),
		).toEqual(["Infisical", "1Password", "Bitwarden"]);
		for (const [name, field] of Object.entries(
			params.requestedSchema.properties,
		)) {
			expect(name).not.toMatch(/TOKEN|SECRET|PASSWORD|KEY$/u);
			expect(field.format).not.toBe("password");
		}
		expect(JSON.stringify(params)).not.toMatch(/Vaultwarden/u);
		expect(Object.keys(params.requestedSchema.properties)).toEqual(["store"]);
		client.send({
			jsonrpc: "2.0",
			id: elicit.id ?? null,
			result: { action: "accept", content: { store: "infisical" } },
		});
		const follow = await client.next((m) => m.method === "elicitation/create");
		const fields = relayElicitSchema.parse(follow.params);
		expect(Object.keys(fields.requestedSchema.properties)).toEqual([
			"INFISICAL_PROJECT_ID",
		]);
		expect(JSON.stringify(fields)).not.toMatch(/1Password|Bitwarden/u);
		client.send({
			jsonrpc: "2.0",
			id: follow.id ?? null,
			result: {
				action: "accept",
				content: { INFISICAL_PROJECT_ID: "proj-123" },
			},
		});
		const done = relayToolResult(await client.answer(pending));
		expect(JSON.stringify(done)).not.toContain("proj-123");
		expect(done.isError).toBeUndefined();
		expect(done.content[0]?.text).toMatch(
			/the selected store.*hobo cd up --hand-off again/su,
		);
		expect(Object.fromEntries(client.saved)).toEqual({
			HOBO_SECRET_STORE: "infisical",
			INFISICAL_PROJECT_ID: "proj-123",
		});
		await client.close();
	});

	it("records nothing when the owner declines, and says to ask again", async () => {
		const client = connectRelay({ elicitation: {} });
		await client.init();
		const pending = client.call("tools/call", {
			name: CHOOSE_SECRET_STORE_TOOL,
			arguments: { family: "cd" },
		});
		const elicit = await client.next((m) => m.method === "elicitation/create");
		client.send({
			jsonrpc: "2.0",
			id: elicit.id ?? null,
			result: { action: "decline" },
		});
		const done = relayToolResult(await client.answer(pending));
		expect(done.content[0]?.text).toMatch(/declined.*Ask again/su);
		expect(client.saved.size).toBe(0);
		await client.close();
	});

	it("refuses an invalid answer where it enters, naming the rule", async () => {
		const client = connectRelay({ elicitation: {} });
		await client.init();
		const pending = client.call("tools/call", {
			name: CHOOSE_SECRET_STORE_TOOL,
			arguments: { family: "cd" },
		});
		const elicit = await client.next((m) => m.method === "elicitation/create");
		client.send({
			jsonrpc: "2.0",
			id: elicit.id ?? null,
			result: { action: "accept", content: { store: "1password" } },
		});
		const follow = await client.next((m) => m.method === "elicitation/create");
		expect(
			Object.keys(
				relayElicitSchema.parse(follow.params).requestedSchema.properties,
			),
		).toEqual(["OP_VAULT_ID", "OP_CONNECT_HOST"]);
		client.send({
			jsonrpc: "2.0",
			id: follow.id ?? null,
			result: { action: "accept", content: { OP_VAULT_ID: "vault-1" } },
		});
		const done = relayToolResult(await client.answer(pending));
		expect(done.isError).toBe(true);
		expect(done.content[0]?.text).toMatch(
			/OP_VAULT_ID.*26 lowercase letters/su,
		);
		expect(client.saved.size).toBe(0);
		await client.close();
	});

	it("shows the MCP App widget where the host renders MCP Apps", async () => {
		const client = connectRelay({
			extensions: {
				"io.modelcontextprotocol/ui": {
					mimeTypes: ["text/html;profile=mcp-app"],
				},
			},
		});
		await client.init();
		const tools = relayToolsSchema.parse(
			(await client.rpc("tools/list")).result,
		).tools;
		const tool = tools.find((t) => t.name === CHOOSE_SECRET_STORE_TOOL);
		expect(tool?._meta).toMatchObject({
			ui: { resourceUri: STORE_CHOICE_RESOURCE_URI },
		});
		expect(
			tools.find((t) => t.name === SUBMIT_STORE_CHOICE_TOOL)?._meta,
		).toMatchObject({
			ui: { resourceUri: STORE_CHOICE_RESOURCE_URI, visibility: ["app"] },
		});
		const page = await client.rpc("resources/read", {
			uri: STORE_CHOICE_RESOURCE_URI,
		});
		const html = relayResourceSchema.parse(page.result).contents[0]?.text ?? "";
		for (const label of ["Infisical", "1Password", "Bitwarden"])
			expect(html).toContain(label);
		expect(html).not.toMatch(/Vaultwarden|type="password"/u);
		const shown = relayToolResult(
			await client.rpc("tools/call", {
				name: CHOOSE_SECRET_STORE_TOOL,
				arguments: { family: "cd" },
			}),
		);
		const choiceTicket = z.string().parse(shown._meta?.hoboChoiceTicket);
		expect(shown._meta).toMatchObject({
			"ui/resourceUri": STORE_CHOICE_RESOURCE_URI,
			hoboChoiceTicket: choiceTicket,
		});
		expect(JSON.stringify(shown.content)).not.toContain(choiceTicket);
		expect(JSON.stringify(shown.structuredContent)).not.toContain(choiceTicket);
		expect(html).not.toContain(choiceTicket);
		const guessed = relayToolResult(
			await client.rpc("tools/call", {
				name: SUBMIT_STORE_CHOICE_TOOL,
				arguments: {
					family: "cd",
					store: "bitwarden",
					choiceTicket: "agent-guessed",
				},
			}),
		);
		expect(guessed.isError).toBe(true);
		expect(client.saved.size).toBe(0);
		await client.rpc("tools/call", {
			name: SUBMIT_STORE_CHOICE_TOOL,
			arguments: {
				family: "cd",
				store: "bitwarden",
				choiceTicket,
			},
		});
		expect(Object.fromEntries(client.saved)).toEqual({
			HOBO_SECRET_STORE: "bitwarden",
			BWS_SERVER: "us",
		});
		await client.close();
	});

	it("refuses a host without a secure owner form", async () => {
		const client = connectRelay({});
		await client.init();
		const tools = relayToolsSchema.parse(
			(await client.rpc("tools/list")).result,
		).tools;
		expect(tools.some((tool) => tool.name === SUBMIT_STORE_CHOICE_TOOL)).toBe(
			false,
		);
		const direct = relayToolResult(
			await client.rpc("tools/call", {
				name: SUBMIT_STORE_CHOICE_TOOL,
				arguments: { family: "cd", store: "bitwarden" },
			}),
		);
		expect(direct.isError).toBe(true);
		const told = relayToolResult(
			await client.rpc("tools/call", {
				name: CHOOSE_SECRET_STORE_TOOL,
				arguments: { family: "cd" },
			}),
		);
		expect(told.content[0]?.text).toMatch(
			/do not ask for store coordinates in conversation/u,
		);
		expect(told.structuredContent).toMatchObject({
			status: "secure-form-unavailable",
			options: ["Infisical", "1Password", "Bitwarden"],
		});
		expect(client.saved.size).toBe(0);
		await client.close();
	});

	it("asks Bitwarden only its cloud and optional server, and nothing about the other stores", async () => {
		const client = connectRelay({ elicitation: {} });
		await client.init();
		const pending = client.call("tools/call", {
			name: CHOOSE_SECRET_STORE_TOOL,
			arguments: { family: "ci" },
		});
		const elicit = await client.next((m) => m.method === "elicitation/create");
		client.send({
			jsonrpc: "2.0",
			id: elicit.id ?? null,
			result: { action: "accept", content: { store: "bitwarden" } },
		});
		const follow = await client.next((m) => m.method === "elicitation/create");
		const fields = relayElicitSchema.parse(follow.params);
		expect(Object.keys(fields.requestedSchema.properties)).toEqual([
			"BWS_SERVER",
			"BITWARDEN_SERVER_URL",
		]);
		expect(JSON.stringify(fields)).not.toMatch(/Infisical|1Password/u);
		client.send({
			jsonrpc: "2.0",
			id: follow.id ?? null,
			result: { action: "accept", content: { BWS_SERVER: "eu" } },
		});
		await client.answer(pending);
		expect(Object.fromEntries(client.saved)).toEqual({
			HOBO_SECRET_STORE: "bitwarden",
			BWS_SERVER: "eu",
		});
		await client.close();
	});

	it("refuses a Bitwarden cloud other than the US or the EU", () => {
		expect(() =>
			parseStoreChoice({ store: "bitwarden", BWS_SERVER: "apac" }),
		).toThrow(StoreChoiceInvalid);
		expect(parseStoreChoice({ store: "bitwarden" })).toMatchObject({
			region: "us",
		});
	});
});

function connectUnverified() {
	const input = new PassThrough();
	const output = new PassThrough();
	const saved = {
		HOBO_SECRET_STORE: "existing",
		INFISICAL_PROJECT_ID: "synthetic-existing",
	};
	const locatorFor = vi.fn(() => ({
		read: async () => ({ ...saved }),
		write: async (values: Record<string, string>) => {
			Object.assign(saved, values);
		},
	}));
	const session = createMcpStdioSession(
		createSecretCaptureApp({
			specs: RELAY_SECRET_CAPTURE_SPECS,
			connector: createInfisicalCaptureConnector({ projectDir: "/synthetic" }),
		}),
		createStoreChoiceApp({ cwd: "/synthetic", locatorFor }),
	);
	const serving = serveMcpStdio({
		server: createHoboMcpServer({ cli: createComposedHoboCli() }),
		auth: localOperatorAuth({}),
		input,
		output,
		session,
		formDeadlineMs: 250,
	});
	let trace = "";
	let buffer = "";
	let nextId = 0;
	const pending = new Map<number, (value: Message) => void>();
	output.on("data", (chunk: Buffer) => {
		trace += chunk.toString();
		buffer += chunk.toString();
		let newline = buffer.indexOf("\n");
		while (newline !== -1) {
			const value = message.parse(JSON.parse(buffer.slice(0, newline)));
			buffer = buffer.slice(newline + 1);
			const id = z.number().safeParse(value.id);
			if (id.success && value.method === undefined) {
				pending.get(id.data)?.(value);
				pending.delete(id.data);
			}
			newline = buffer.indexOf("\n");
		}
	});
	return {
		saved,
		locatorFor,
		trace: () => trace,
		send(value: Message) {
			input.write(`${JSON.stringify(value)}\n`);
		},
		rpc(method: string, params: JsonObject = {}) {
			const id = ++nextId;
			const answer = new Promise<Message>((resolve) =>
				pending.set(id, resolve),
			);
			input.write(
				`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
			);
			return answer;
		},
		async close() {
			input.end();
			await serving;
		},
	};
}

describe("owner store choice without a verified owner session", () => {
	it.each([
		["no advertised form", {}],
		["advertised form", { elicitation: { form: {} } }],
		[
			"advertised app",
			{
				extensions: {
					"io.modelcontextprotocol/ui": {
						mimeTypes: ["text/html;profile=mcp-app"],
					},
				},
			},
		],
		[
			"both advertised",
			{
				elicitation: {},
				extensions: {
					"io.modelcontextprotocol/ui": {
						mimeTypes: ["text/html;profile=mcp-app"],
					},
				},
			},
		],
	])(
		"refuses %s without collecting or saving a choice",
		async (_label, capabilities) => {
			const stderr = vi.spyOn(process.stderr, "write");
			stderr.mockImplementation(() => true);
			const client = connectUnverified();
			const marker = "synthetic-private-owner-coordinate";
			try {
				await client.rpc("initialize", {
					protocolVersion: "2025-06-18",
					capabilities: { ...capabilities, syntheticPrivateField: marker },
				});
				const listed = await client.rpc("tools/list");
				const tools = z
					.object({ tools: z.array(z.object({ name: z.string() })) })
					.parse(listed.result).tools;
				expect(tools.map((tool) => tool.name)).toContain(
					CHOOSE_SECRET_STORE_TOOL,
				);
				const choice = await client.rpc("tools/call", {
					name: CHOOSE_SECRET_STORE_TOOL,
					arguments: { family: "cd", INFISICAL_PROJECT_ID: marker },
				});
				expect(choice.result).toMatchObject({
					isError: true,
					content: [
						{
							type: "text",
							text: "Private owner store selection is not available in this HoBo MCP session. This tool cannot establish an owner store session.",
						},
					],
					structuredContent: {
						status: "secure-form-unavailable",
						reason: "owner-setup-unavailable",
					},
				});
				const submitted = await client.rpc("tools/call", {
					name: SUBMIT_STORE_CHOICE_TOOL,
					arguments: {
						family: "ci",
						store: "infisical",
						INFISICAL_PROJECT_ID: marker,
						OP_VAULT_ID: marker,
						BITWARDEN_SERVER_URL: marker,
					},
				});
				expect(submitted.result).toMatchObject({
					isError: true,
					structuredContent: {
						status: "secure-form-unavailable",
						reason: "owner-setup-unavailable",
					},
				});
				client.send({
					jsonrpc: "2.0",
					id: "hobo-1",
					result: {
						action: "accept",
						content: { INFISICAL_PROJECT_ID: marker },
					},
				});
				await client.rpc("ping");
				expect(client.saved).toEqual({
					HOBO_SECRET_STORE: "existing",
					INFISICAL_PROJECT_ID: "synthetic-existing",
				});
				expect(client.trace()).not.toContain("elicitation/create");
				expect(client.trace()).not.toContain(marker);
				expect(JSON.stringify(stderr.mock.calls)).not.toContain(marker);
			} finally {
				await client.close();
			}
		},
	);
});
