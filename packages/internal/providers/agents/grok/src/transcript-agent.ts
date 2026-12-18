import type { GovernedAcpClient } from "@hobo/agents-acp";
import {
	createTranscriptAgent,
	editAndTestTranscript,
	type TranscriptAcpAgent,
	type TranscriptAgentOptions,
} from "@hobo/agents-swe-shared";

export type {
	GoldenTranscriptStep,
	TranscriptAcpAgent,
	TranscriptAgentOptions,
} from "@hobo/agents-swe-shared";
export const GROK_GOLDEN_TRANSCRIPT = "grok-swe-task-edit-and-test/v1";
export const GOLDEN_TRANSCRIPT = editAndTestTranscript();

export function createGrokTranscriptAgent(
	client: GovernedAcpClient,
	options: TranscriptAgentOptions = {},
): TranscriptAcpAgent {
	return createTranscriptAgent(
		"sess-grok-1",
		GOLDEN_TRANSCRIPT,
		client,
		options,
	);
}
