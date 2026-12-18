import { type Composition, composeDashboard } from "@hobo/ui-widgets";
import { checkSampleFailure } from "./_generated/cue/claude_app/parse.js";
import { DEFAULT_DASHBOARD } from "./default-dashboard.js";

type WidgetLibrary = Parameters<typeof composeDashboard>[0];

export type SampleOptions = Readonly<{
	signal?: AbortSignal;
	onText?: (update: Readonly<{ text: string; delta: string }>) => void;
	modelTier?: "quick" | "default" | "complex";
}>;

export type Sampler = (
	input: string,
	options?: SampleOptions,
) => Promise<Readonly<{ text: string; truncated: boolean }>>;

export type ComposeOutcome =
	| Readonly<{ kind: "composed"; program: string; composition: Composition }>
	| Readonly<{ kind: "unavailable" }>
	| Readonly<{ kind: "cancelled"; text: string }>
	| Readonly<{ kind: "failed"; code: string; text: string }>;

export const MAX_REQUEST_RUNES = 500;

const HIDDEN = new Set([
	"not_granted",
	"sampling_disabled",
	"not_declared",
	"capability_disabled",
	"capability_removed",
]);

const FENCE = /```[a-z-]*\n([\s\S]*?)```/;

export function composePrompt(
	library: WidgetLibrary,
	request: string,
	servedTools: readonly string[],
): string {
	return [
		library.prompt({
			preamble:
				"You lay out a HoBo operator dashboard. Answer with an OpenUI Lang program only, with no prose.",
			additionalRules: [
				`A Widget source must be one of these HoBo observation tools: ${servedTools.join(", ")}.`,
				"Use at most 24 widgets. Each widget id is unique, lowercase, and at most 64 characters.",
				"Widgets only read. Add a ToolAction only when the operator asks to act, with a tool from the same list, and put it in the Dashboard actions list. Each action runs once, only after the person confirms. Never add forms or other buttons.",
			],
			examples: [DEFAULT_DASHBOARD],
			toolCalls: false,
			bindings: false,
		}),
		"The operator asks for:",
		request.slice(0, MAX_REQUEST_RUNES),
	].join("\n\n");
}

export function extractProgram(text: string): string {
	return (FENCE.exec(text)?.[1] ?? text).trim();
}

export async function requestDashboard(
	sample: Sampler,
	library: WidgetLibrary,
	request: string,
	servedTools: readonly string[],
	options: SampleOptions = {},
): Promise<ComposeOutcome> {
	try {
		const { text } = await sample(
			composePrompt(library, request, servedTools),
			options,
		);
		const program = extractProgram(text);
		return {
			kind: "composed",
			program,
			composition: composeDashboard(library, program, servedTools),
		};
	} catch (error) {
		const failure = checkSampleFailure(error);
		const code = failure.ok ? failure.value.code : "upstream_error";
		const text = failure.ok ? (failure.value.text ?? "") : "";
		if (HIDDEN.has(code)) return { kind: "unavailable" };
		if (code === "cancelled") return { kind: "cancelled", text };
		return { kind: "failed", code, text };
	}
}
