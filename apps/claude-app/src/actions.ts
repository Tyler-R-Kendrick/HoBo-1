import type { ParsedAction } from "@hobo/ui-widgets";
import {
	checkCallFailure,
	type ParsedActionOutcome,
	parseActionOutcome,
} from "./_generated/cue/claude_app/parse.js";
import type { ActionOutcome } from "./_generated/cue/claude_app/types.js";
import { MONITOR_SERVER } from "./connector.js";

export type CalledResult = Readonly<{
	content?: readonly Readonly<{ type: string; text?: string }>[];
	payload?: unknown;
}>;

export type ActionInput = NonNullable<ParsedAction["input"]>;

export type ActionCaller = Readonly<{
	callTool(
		server: string,
		tool: string,
		input: Readonly<ActionInput>,
	): Promise<CalledResult>;
}>;

const MAX_TEXT_RUNES = 2000;

function clip(text: string): string {
	return [...text].slice(0, MAX_TEXT_RUNES).join("");
}

function resultText(result: CalledResult): string {
	const blocks = (result.content ?? [])
		.map((block) => (block.type === "text" ? (block.text ?? "") : ""))
		.filter((text) => text.length > 0);
	if (blocks.length > 0) return clip(blocks.join("\n"));
	return result.payload === undefined
		? "The tool answered with no text."
		: clip(JSON.stringify(result.payload, null, 2));
}

export async function runAction(
	caller: ActionCaller,
	action: ParsedAction,
	server: string = MONITOR_SERVER,
): Promise<ParsedActionOutcome> {
	const base = { actionId: action.id, tool: action.tool, server };
	try {
		const result = await caller.callTool(
			server,
			action.tool,
			action.input ?? {},
		);
		return parseActionOutcome({
			...base,
			state: "done",
			text: resultText(result),
		});
	} catch (error) {
		const failure = checkCallFailure(error);
		const code = failure.ok ? failure.value.code : "upstream_error";
		const text = clip(
			(failure.ok ? failure.value.message : undefined) || "The call failed.",
		);
		const outcome: ActionOutcome = {
			...base,
			state:
				code === "cancelled"
					? "declined"
					: code === "server_not_connected"
						? "unavailable"
						: "failed",
			code,
			text,
		};
		return parseActionOutcome(outcome);
	}
}
