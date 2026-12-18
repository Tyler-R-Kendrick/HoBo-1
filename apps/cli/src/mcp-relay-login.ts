import { setTimeout as delay } from "node:timers/promises";
import type { HttpsOrigin } from "@hobo/ci";
import { z } from "zod";

import type { JsonObject } from "./json.js";
import type {
	CallToolResult,
	ClientRequest,
	StoreChoiceToolDefinition,
} from "./mcp-store-choice.js";
import {
	parseRelayOrigin,
	type RelayLoginError,
	type RelayOwnerSessions,
} from "./relay-owner-session.js";

// public-contract: the MCP tool that signs this HoBo server in to the owner's already configured CI relay.
export const RELAY_LOGIN_TOOL = "relay_login";

type ToolResult = CallToolResult;

const elicited = z.object({
	action: z.enum(["accept", "decline", "cancel"]),
	content: z
		.object({ relay: z.string().max(2048) })
		.loose()
		.optional(),
});

function result(
	message: string,
	structured: JsonObject,
	isError = false,
): ToolResult {
	return {
		content: [{ type: "text", text: message }],
		structuredContent: structured,
		...(isError ? { isError: true } : undefined),
	};
}

const established = (expiresInSeconds: number) =>
	result(
		"HoBo is signed in to the owner's HoBo CI relay for this server's lifetime. hobo ci and hobo cd verbs resolve owner://HOBO_CI_ACCOUNT_TOKEN and github-app://<owner>/<repo> through it; nothing is returned to you and nothing is stored on this machine.",
		{ status: "established", expiresInSeconds },
	);

const PENDING = result(
	"The owner has the GitHub confirmation in front of them; HoBo is waiting for it. Call relay_login again once they say they confirmed.",
	{ status: "pending" },
);

function failed(error: RelayLoginError): ToolResult {
	return result(
		`${error.message} Nothing was stored. ${error.remediation.join(" ")}`,
		{ status: "failed", code: error.code },
		true,
	);
}

const UNAVAILABLE = result(
	"This host shows no MCP forms, so HoBo cannot ask the owner for their relay privately. Nothing was collected. Do not ask the owner for the relay address in chat.",
	{ status: "secure-form-unavailable", reason: "no-private-owner-form" },
	true,
);

export const RELAY_LOGIN_DEFINITION: StoreChoiceToolDefinition = {
	name: RELAY_LOGIN_TOOL,
	title: "Sign in to the owner's HoBo CI relay",
	description:
		"Reconnect HoBo to the owner's already configured HoBo CI relay with one GitHub confirmation, instead of the store setup form. The owner gives the relay address in a private host form and confirms a code at GitHub; the session lives only in this server's memory. Returns a status, never the address, code or session.",
	inputSchema: {
		type: "object",
		properties: {},
		additionalProperties: false,
	},
};

export interface RelayLoginTool {
	call(
		args: JsonObject,
		support: Readonly<{ formElicitation: boolean }>,
		request: ClientRequest | undefined,
	): Promise<ToolResult>;
}

export function createRelayLoginTool(options: {
	readonly relay: RelayOwnerSessions;
	readonly sleep?: (ms: number) => Promise<void>;
	readonly waitMs?: number;
}): RelayLoginTool {
	const sleep = options.sleep ?? ((ms: number) => delay(ms));
	const waitMs = options.waitMs ?? 120_000;

	const settled = async (grant: Promise<unknown>) => {
		const outcome = await Promise.race([
			grant.then(
				() => "done" as const,
				() => "failed" as const,
			),
			sleep(waitMs).then(() => "waiting" as const),
		]);
		const state = options.relay.state();
		if (outcome === "done" && state.status === "established")
			return established(state.expiresInSeconds);
		if (state.status === "failed") return failed(state.error);
		return PENDING;
	};

	const withForm = async (
		origin: HttpsOrigin,
		request: ClientRequest,
	): Promise<ToolResult> => {
		const grant = options.relay.begin({
			origin,
			present: async (confirmation) => {
				void request("elicitation/create", {
					mode: "form",
					message: `Open ${confirmation.verificationUri}, sign in as the owner of HoBo's GitHub App installation, and enter the code ${confirmation.userCode}. Then choose Done. HoBo keeps this session only in memory.`,
					requestedSchema: {
						type: "object",
						properties: {
							confirmed: {
								type: "boolean",
								title: "I entered the code at GitHub",
							},
						},
					},
				}).catch(() => undefined);
			},
		});
		grant.catch(() => undefined);
		return settled(grant);
	};

	return {
		async call(_args, support, request) {
			const state = options.relay.state();
			if (state.status === "established")
				return established(state.expiresInSeconds);
			if (state.status === "pending") return PENDING;
			if (support.formElicitation && request !== undefined) {
				const answer = elicited.safeParse(
					await request("elicitation/create", {
						mode: "form",
						message:
							"Sign HoBo in to your already configured HoBo CI relay. Only HoBo reads the address; it is kept in this session's memory and never stored or shown to the agent.",
						requestedSchema: {
							type: "object",
							properties: {
								relay: {
									type: "string",
									title: "Relay address (https)",
									format: "uri",
								},
							},
							required: ["relay"],
						},
					}),
				);
				if (
					!answer.success ||
					answer.data.action !== "accept" ||
					answer.data.content === undefined
				)
					return result(
						"The owner closed the relay sign-in; nothing was collected. Call relay_login again when they are ready.",
						{ status: "cancel" },
					);
				let origin: HttpsOrigin;
				try {
					origin = parseRelayOrigin(answer.data.content.relay);
				} catch {
					return result(
						"The address the owner gave is not an https origin; nothing was used. Call relay_login again.",
						{ status: "invalid", rule: "https-origin" },
						true,
					);
				}
				return withForm(origin, request);
			}
			return UNAVAILABLE;
		},
	};
}
