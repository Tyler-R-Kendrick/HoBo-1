import { equals } from "@bufbuild/protobuf";
import { AgentConfigSchema } from "@hobo/ci-agent-core/records";
import { z } from "zod";
import {
	AGENT_ENGINE_KINDS,
	AGENT_MODES,
	agentPolicies,
	type ParsedAgentConfig,
} from "./config.js";

const Host = z.enum(["daemon", "relay", "embedded"]);
const Policy = z.strictObject({
	version: z.literal(1),
	role: z.literal("queue"),
	hosts: z.array(Host).min(1).max(3).readonly(),
	tools: z.literal("none"),
	maxMode: z.enum(AGENT_MODES),
	publish: z.boolean(),
	budget: z.strictObject({
		maxInputTokens: z.int().positive(),
		maxOutputTokens: z.int().positive(),
		maxTokensPerDay: z.int().positive(),
		timeoutSeconds: z.int().positive(),
		maxResolutionsPerTick: z.int().positive(),
	}),
	engines: z
		.array(
			z.strictObject({
				id: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/),
				kind: z.enum(AGENT_ENGINE_KINDS),
				model: z.string().min(1).max(200),
			}),
		)
		.min(1)
		.max(8)
		.readonly(),
});

export type QueueProfile = z.input<typeof Policy>;
export type QueueHost = z.infer<typeof Host>;

export function resolveQueueProfile(
	request: ParsedAgentConfig,
	trusted: ParsedAgentConfig,
	profile: QueueProfile,
	host: QueueHost,
) {
	const parsed = Policy.safeParse(profile);
	if (!parsed.success)
		throw new Error(
			"Use a version 1 queue profile with no tools and explicit limits",
		);
	const policy = parsed.data;
	if (!policy.hosts.includes(host))
		throw new Error("Run the queue on an approved host");
	if (
		!trusted ||
		trusted === request ||
		!equals(AgentConfigSchema, trusted, request)
	)
		throw new Error("Restore the exact owner-approved CI agent configuration");
	if (
		AGENT_MODES.indexOf(request.mode) > AGENT_MODES.indexOf(policy.maxMode) ||
		(!policy.publish && request.mode !== "observe")
	)
		throw new Error("Use an approved queue mode and publishing grant");
	const { budget } = agentPolicies(request);
	const limits = policy.budget;
	if (
		budget.maxInputTokens > limits.maxInputTokens ||
		budget.maxOutputTokens > limits.maxOutputTokens ||
		budget.maxTokensPerDay > BigInt(limits.maxTokensPerDay) ||
		budget.maxResolutionsPerTick > limits.maxResolutionsPerTick ||
		budget.timeoutSeconds > limits.timeoutSeconds
	)
		throw new Error("Reduce the approved queue budget to the host limits");
	for (const engine of request.engines) {
		if (
			!policy.engines.some(
				({ id, kind, model }) =>
					engine.id === id && engine.kind === kind && engine.model === model,
			)
		)
			throw new Error(
				"Approve the full queue engine chain including each fallback",
			);
		if (engine.kind !== "harness" && !engine.credential)
			throw new Error("Approve each queue API engine and name its credential");
	}
	return {
		source: "owner" as const,
		role: policy.role,
		host,
		tools: policy.tools,
		mode: request.mode,
		publish: request.mode !== "observe",
		engines: request.engines.map(({ id, kind, model }) => ({
			id,
			kind,
			model,
		})),
		budget: {
			maxInputTokens: budget.maxInputTokens,
			maxOutputTokens: budget.maxOutputTokens,
			maxTokensPerDay: Number(budget.maxTokensPerDay),
			maxResolutionsPerTick: budget.maxResolutionsPerTick,
			timeoutSeconds: budget.timeoutSeconds,
		},
	};
}
