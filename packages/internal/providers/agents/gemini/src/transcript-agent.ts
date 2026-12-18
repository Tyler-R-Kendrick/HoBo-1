import type { GovernedAcpClient } from "@hobo/agents-acp";
import {
	createTranscriptAgent,
	type GoldenTranscriptStep,
	type TranscriptAcpAgent,
	type TranscriptAgentOptions,
} from "@hobo/agents-swe-shared";

export type {
	GoldenTranscriptStep,
	TranscriptAcpAgent,
	TranscriptAgentOptions,
} from "@hobo/agents-swe-shared";

import { ACP_PROTOCOL_VERSION } from "@hobo/agents-acp";
export const STOCK_ACP_PROTOCOL_VERSION = ACP_PROTOCOL_VERSION;
export const GEMINI_GOLDEN_TRANSCRIPT = "gemini-swe-task-fix-tests/v1";
export const GOLDEN_TRANSCRIPT: readonly GoldenTranscriptStep[] = [
	{ kind: "update", value: "plan" },
	{ kind: "update", value: "agent_message_chunk" },
	{ kind: "tool-permission", value: "workspace:read src", toolCallId: "t-1" },
	{ kind: "update", value: "tool_call_update" },
	{
		kind: "tool-permission",
		value: "workspace:write edit src/index.ts",
		toolCallId: "t-2",
	},
	{ kind: "update", value: "tool_call_update" },
	{ kind: "update", value: "agent_message_chunk" },
];

export function createGeminiTranscriptAgent(
	client: GovernedAcpClient,
	options: TranscriptAgentOptions = {},
): TranscriptAcpAgent {
	return createTranscriptAgent(
		"sess-gemini-1",
		GOLDEN_TRANSCRIPT,
		client,
		options,
	);
}
