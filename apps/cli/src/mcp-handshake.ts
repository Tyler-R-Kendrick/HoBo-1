export const HOBO_MCP_PROTOCOL_VERSION = "2025-06-18";

export const HOBO_MCP_SERVER_NAME = "hobo-mcp";

export const HOBO_MCP_SERVER_VERSION = "0.0.1";

export const OPENSESAME_CREDENTIALS = "opensesame";

export function initializeResult(
	requested: string | undefined,
	withSession: boolean,
) {
	const result = {
		protocolVersion: requested ?? HOBO_MCP_PROTOCOL_VERSION,
		capabilities: withSession
			? { tools: { listChanged: true }, resources: {} }
			: { tools: {} },
		serverInfo: {
			name: HOBO_MCP_SERVER_NAME,
			version: HOBO_MCP_SERVER_VERSION,
		},
	};
	if (!withSession) return result;
	return {
		...result,
		instructions:
			"A HoBo MCP connection does not by itself connect an owner secret store. On initial connection, establish or reuse the owner's store session through HoBo's private owner setup: call choose_secret_store with the project directory as cwd. It reuses an established session, or asks the owner privately (a host form or HoBo's widget, never the agent) to choose their store and sign in, and returns only a status for the selected store. HoBo verbs then read the provider credentials they need from that session; credential values never reach the agent. If it reports secure-form-unavailable or sign-in-needed, do not claim the store is connected. Keep store settings, connection references, and credentials out of chat and agent-visible tool arguments.",
	};
}
