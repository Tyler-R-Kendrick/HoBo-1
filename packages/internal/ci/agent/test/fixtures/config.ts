import type { z } from "zod";
import {
	type AgentMode,
	agentConfigBoundary,
	agentPolicies,
	DEFAULT_COMMIT_IDENTITY,
} from "../../src/config.js";

const { schema: AgentConfigDocumentSchema, parse: parseAgentConfig } =
	agentConfigBoundary({
		engineKinds: ["test"],
		credentialRef: /^env:[A-Z][A-Z0-9_]*$/,
		protectedPaths: [".github/**"],
		identity: DEFAULT_COMMIT_IDENTITY,
		checkEngine() {},
	});
type Document = z.input<typeof AgentConfigDocumentSchema>;
/** The policy blocks a test may override; everything else takes its default. */
export type PolicyOverrides = Pick<Document, "queue" | "resolution" | "budget">;

export function testConfig(mode: AgentMode, overrides: PolicyOverrides = {}) {
	return parseAgentConfig(
		JSON.stringify({
			mode,
			engines: [{ id: "m", kind: "test", model: "test-model" }],
			...overrides,
		}),
	);
}

export const testPolicies = (overrides: PolicyOverrides = {}) =>
	agentPolicies(testConfig("observe", overrides));
