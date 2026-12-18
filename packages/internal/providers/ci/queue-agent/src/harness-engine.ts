import type { HarnessAgentAdapter } from "@ai-sdk/harness/agent";
import type { ResolutionEngine } from "@hobo/ci-agent-core/resolver";
import { z } from "zod";
import {
	EngineAnswerSchema,
	RESOLUTION_INSTRUCTIONS,
	resolutionPrompt,
} from "./ai-sdk-engine.js";
import { HarnessFailure } from "./harness-registry.js";

/** One prompt to an agent runtime, and the text it answered with. */
export interface HarnessRunner {
	run(input: { prompt: string; signal: AbortSignal }): Promise<{
		text: string;
		usage: { inputTokens: number; outputTokens: number };
	}>;
}

/** Appended to the standing instructions: a runtime answers in text, not a schema. */
// public-contract: the answer format harness engines are held to; parseHarnessAnswer reads it.
export const HARNESS_ANSWER_FORMAT =
	'Do not use any tool. Reply with one JSON object and nothing else, of the form {"regions":[{"id":0,"resolution":"...","confidence":0.9}]}.';

/** The JSON object in a runtime's reply: the whole reply, or its one fenced block. */
export function parseHarnessAnswer(text: string) {
	if (Buffer.byteLength(text) > 1_048_576)
		throw new HarnessFailure("invalid-output");
	try {
		const fenced = /```(?:json)?\s*\n([\s\S]*?)\n```/.exec(text)?.[1];
		return EngineAnswerSchema.parse(JSON.parse((fenced ?? text).trim()));
	} catch {
		throw new HarnessFailure("invalid-output");
	}
}

/**
 * An engine over a coding-agent runtime (Claude Code, Codex, OpenCode, Pi,
 * Grok Build) instead of a model API. It gets the same document and the
 * same checks as a model engine; an answer that is not the expected JSON
 * throws, so the resolver moves to the next engine.
 */
export function createHarnessEngine(options: {
	id: string;
	adapter: string;
	runner: HarnessRunner;
}): ResolutionEngine {
	return {
		id: options.id,
		model: options.adapter,
		async resolve(request) {
			request.signal.throwIfAborted();
			let reply: Awaited<ReturnType<HarnessRunner["run"]>>;
			try {
				reply = await options.runner.run({
					prompt: resolutionPrompt(request),
					signal: request.signal,
				});
			} catch (error) {
				request.signal.throwIfAborted();
				throw new HarnessFailure(
					error instanceof HarnessFailure ? error.code : "failed",
				);
			}
			request.signal.throwIfAborted();

			const usage = z
				.object({
					inputTokens: z.int().nonnegative(),
					outputTokens: z.int().nonnegative().max(request.maxOutputTokens),
				})
				.safeParse(reply.usage);
			if (!usage.success) throw new HarnessFailure("invalid-output");
			return {
				regions: parseHarnessAnswer(reply.text).regions,
				usage: usage.data,
			};
		},
	};
}

const ADAPTER_PACKAGES = new Map([
	["claude-code", "@ai-sdk/harness-claude-code"],
	["codex", "@ai-sdk/harness-codex"],
	["opencode", "@ai-sdk/harness-opencode"],
	["pi", "@ai-sdk/harness-pi"],
	["grok-build", "@ai-sdk/harness-grok-build"],
]);
const HarnessExport = z
	.object({ specificationVersion: z.literal("harness-v1") })
	.loose();

/**
 * A runner over the AI SDK harness agent, with every built-in tool of the
 * runtime switched off and an empty in-memory sandbox, so the runtime sees
 * the conflict text and nothing else. The runtime signs in on its own (for
 * example Claude Code with `ANTHROPIC_API_KEY`); the agent holds no
 * credential for it. Each run is a fresh session, destroyed afterwards.
 */
export async function createAiSdkHarnessRunner(
	adapter: string,
	instructions = `${RESOLUTION_INSTRUCTIONS}\n${HARNESS_ANSWER_FORMAT}`,
): Promise<HarnessRunner> {
	const packageName = ADAPTER_PACKAGES.get(adapter);
	if (!packageName) throw new Error(`unknown CI agent harness: ${adapter}`);
	const [{ HarnessAgent }, { createJustBashSandbox }, module] =
		await Promise.all([
			import("@ai-sdk/harness/agent"),
			import("@ai-sdk/sandbox-just-bash"),
			import(packageName).catch(() => {
				throw new Error(
					`CI agent harness ${adapter} needs ${packageName} installed next to @hobo/ci-agent`,
				);
			}),
		]);
	const exported = z.record(z.string(), z.unknown()).parse(module);
	const name = Object.keys(exported).find(
		(key) => HarnessExport.safeParse(exported[key]).success,
	);
	if (!name) throw new Error(`${packageName} exports no harness`);
	return {
		async run({ prompt, signal }) {
			signal.throwIfAborted();
			const agent = new HarnessAgent({
				// SAFETY: the export was checked to carry the harness-v1 specification marker.
				harness: exported[name] as HarnessAgentAdapter,
				instructions,
				activeTools: [],
				permissionMode: "allow-reads",
				sandbox: createJustBashSandbox(),
			});
			const session = await agent.createSession({ abortSignal: signal });
			try {
				signal.throwIfAborted();
				const result = await agent.generate({
					prompt,
					session,
					abortSignal: signal,
				});
				signal.throwIfAborted();
				const { inputTokens, outputTokens } = result.usage;
				if (inputTokens === undefined || outputTokens === undefined)
					throw new HarnessFailure("invalid-output");
				return { text: result.text, usage: { inputTokens, outputTokens } };
			} finally {
				await session.destroy().catch(() => {
					throw new HarnessFailure("cleanup");
				});
			}
		},
	};
}
