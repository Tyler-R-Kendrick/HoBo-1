import {
	type AgentConfigBoundary,
	agentConfigBoundary,
	ALWAYS_PROTECTED_PATHS as shared,
} from "@hobo/ci-agent-core/config";

export {
	AGENT_MODES,
	type AgentMode,
	agentPolicies,
	matchesAnyPath,
	type ParsedAgentConfig,
} from "@hobo/ci-agent-core/config";
export const DEFAULT_COMMIT_IDENTITY = Object.freeze({
	name: "hobo-ci-agent",
	email: "hobo-ci-agent@users.noreply.github.com",
});

export const AGENT_ENGINE_KINDS = [
	"gateway",
	"openai",
	"anthropic",
	"google",
	"openai-compatible",
	"harness",
] as const;
export type AgentEngineKind = (typeof AGENT_ENGINE_KINDS)[number];

export const AGENT_HARNESSES = [
	"claude-code",
	"codex",
	"pi",
	"opencode",
	"grok-build",
] as const;

export const ALWAYS_PROTECTED_PATHS = Object.freeze([".github/**", ...shared]);
const boundary: AgentConfigBoundary = agentConfigBoundary({
	engineKinds: AGENT_ENGINE_KINDS,
	credentialRef: /^(env|github-secret):[A-Z][A-Z0-9_]{0,63}$/,
	protectedPaths: [".github/**"],
	identity: DEFAULT_COMMIT_IDENTITY,
	checkEngine(engine, issue) {
		if (
			(engine.kind === "openai-compatible") !==
			(engine.baseUrl !== undefined)
		)
			issue("baseUrl belongs to openai-compatible engines only");
		if (engine.kind !== "harness") return;
		if (!AGENT_HARNESSES.some((harness) => harness === engine.model))
			issue("unknown harness");
		if (engine.credential !== undefined)
			issue("a harness signs in on its own host");
	},
});
export const AgentConfigDocumentSchema: AgentConfigBoundary["schema"] =
	boundary.schema;
export const parseAgentConfig: AgentConfigBoundary["parse"] = boundary.parse;
