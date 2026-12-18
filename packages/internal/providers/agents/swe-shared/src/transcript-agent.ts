import type { AcpAgentConnection, GovernedAcpClient } from "@hobo/agents-acp";

export interface GoldenTranscriptStep {
	readonly kind: "update" | "tool-permission";
	readonly value: string;
	readonly toolCallId?: string;
}

export function editAndTestTranscript(): readonly GoldenTranscriptStep[] {
	return [
		{ kind: "update", value: "plan" },
		{
			kind: "tool-permission",
			value: "workspace:read src/math.ts",
			toolCallId: "t-1",
		},
		{ kind: "update", value: "tool_call_update" },
		{
			kind: "tool-permission",
			value: "workspace:write edit src/math.ts",
			toolCallId: "t-2",
		},
		{ kind: "update", value: "tool_call_update" },
		{
			kind: "tool-permission",
			value: "tests:run pnpm test",
			toolCallId: "t-3",
		},
		{ kind: "update", value: "tool_call_update" },
		{ kind: "update", value: "agent_message_chunk" },
	];
}

export interface TranscriptAgentOptions {
	readonly transcript?: readonly GoldenTranscriptStep[];
	readonly sessionId?: string;
}

export interface TranscriptAcpAgent extends AcpAgentConnection {
	readonly observed: {
		granted: string[];
		refused: string[];
		cancelled: boolean;
	};
}

export function createTranscriptAgent(
	defaultSessionId: string,
	defaultTranscript: readonly GoldenTranscriptStep[],
	client: GovernedAcpClient,
	options: TranscriptAgentOptions = {},
): TranscriptAcpAgent {
	const transcript = options.transcript ?? defaultTranscript;
	const sessionId = options.sessionId ?? defaultSessionId;
	const observed: TranscriptAcpAgent["observed"] = {
		granted: [],

		refused: [],
		cancelled: false,
	};

	return {
		observed,

		async initialize(params) {
			return { protocolVersion: params.protocolVersion };
		},

		async newSession() {
			return { sessionId };
		},

		async prompt(params) {
			for (const step of transcript) {
				if (step.kind === "update") {
					await client.sessionUpdate({
						sessionId: params.sessionId,
						update: { sessionUpdate: step.value },
					});
					continue;
				}
				const { outcome } = await client.requestPermission({
					sessionId: params.sessionId,
					toolCall: {
						toolCallId: step.toolCallId ?? "t-0",
						title: step.value,
						rawInput: { action: step.value },
					},
					options: [
						{ optionId: "allow", name: "Allow", kind: "allow_once" },
						{ optionId: "reject", name: "Reject", kind: "reject_once" },
					],
				});
				if (outcome.outcome === "cancelled") {
					observed.cancelled = true;
					return { stopReason: "cancelled" };
				}
				if (outcome.optionId === "allow") {
					observed.granted.push(step.value);
				} else {
					observed.refused.push(step.value);
				}
			}
			return { stopReason: "end_turn" };
		},

		async cancel() {
			observed.cancelled = true;
		},
	};
}
