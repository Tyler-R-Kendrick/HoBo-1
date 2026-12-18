import { createHash } from "node:crypto";
import { create, toBinary } from "@bufbuild/protobuf";
import {
	AgentDefinitionSchema,
	AgentProposalSchema,
	AgentTaskSchema,
} from "./_generated/agent_task_pb.js";
import {
	parseAgentDecision,
	parseAgentDefinition,
	parseAgentEvidence,
	parseAgentProposal,
	parseAgentTask,
} from "./_generated/cue/data_models/parse.js";
import type {
	AgentDecision,
	AgentDefinition,
	AgentEvidence,
	AgentProposal,
	AgentTask,
} from "./_generated/cue/data_models/types.js";
import { agent } from "./agent.js";
import { permitsAgentAction } from "./agent-authority.js";
import { FatalError } from "./errors.js";
import type { WorkflowEngine, WorkflowRunHandle } from "./workflow.js";
import { workflowName, workflowRunId } from "./workflow-identity.js";

function digest(domain: string, bytes: Uint8Array) {
	return createHash("sha256")
		.update(domain)
		.update("\0")
		.update(bytes)
		.digest("hex");
}

export function agentTaskDigest(value: AgentTask) {
	return digest(
		AgentTaskSchema.typeName,
		toBinary(AgentTaskSchema, create(AgentTaskSchema, parseAgentTask(value))),
	);
}

export function agentProposalDigest(value: AgentProposal) {
	return digest(
		AgentProposalSchema.typeName,
		toBinary(
			AgentProposalSchema,
			create(AgentProposalSchema, parseAgentProposal(value)),
		),
	);
}

function boundProposal(
	role: AgentDefinition,
	task: AgentTask,
	evidence: AgentEvidence,
	value: AgentProposal,
	now: number,
) {
	const proposal = parseAgentProposal(value);
	if (
		!Number.isSafeInteger(now) ||
		evidence.tenant !== task.tenant ||
		evidence.target !== task.target ||
		evidence.revision !== task.revision ||
		evidence.capturedAt > now ||
		proposal.taskDigest !== agentTaskDigest(task) ||
		proposal.target !== task.target ||
		proposal.revision !== task.revision ||
		proposal.policy !== task.policy ||
		proposal.evidenceDigest !== evidence.digest ||
		proposal.expiresAt > task.deadline ||
		proposal.expiresAt <= now ||
		role.role !== task.role ||
		role.version !== task.version ||
		!role.capabilities?.includes(proposal.action)
	)
		throw new FatalError("agent proposal denied");
	return { ...proposal };
}

export interface AgentTaskPorts {
	engine: WorkflowEngine;
	nowMs(): number;
	authorize(
		task: Readonly<AgentTask>,
		signal: AbortSignal,
	): Promise<AgentEvidence>;
	reason(
		task: Readonly<AgentTask>,
		evidence: Readonly<AgentEvidence>,
		signal: AbortSignal,
	): Promise<AgentProposal>;
}

function interruptible<T>(
	signal: AbortSignal,
	run: () => Promise<T>,
): Promise<T> {
	signal.throwIfAborted();
	return new Promise<T>((resolve, reject) => {
		const abort = () => reject(new FatalError("agent attempt interrupted"));
		signal.addEventListener("abort", abort, { once: true });
		run()
			.then(resolve, reject)
			.finally(() => signal.removeEventListener("abort", abort));
	});
}

export function registerAgentRole(
	definition: AgentDefinition,
	ports: AgentTaskPorts,
) {
	const role = parseAgentDefinition(definition);
	const name = workflowName(
		digest(
			AgentDefinitionSchema.typeName,
			toBinary(AgentDefinitionSchema, create(AgentDefinitionSchema, role)),
		),
	);
	const active = new Map<
		string,
		{
			controller: AbortController;
			result: Promise<WorkflowRunHandle<AgentProposal>>;
		}
	>();
	function run(value: AgentTask) {
		const task = parseAgentTask(value);
		if (role.role !== task.role || role.version !== task.version)
			throw new FatalError("unregistered agent role");
		const id = workflowRunId(agentTaskDigest(task));
		const current = active.get(id);
		if (current) return current.result;
		const controller = new AbortController();
		const { signal } = controller;
		const workflow = agent<AgentTask, AgentProposal>({
			name,
			run(ctx, input) {
				return ctx.step(
					"agent.propose",
					async () => {
						const remaining = input.deadline - ports.nowMs();
						if (
							!Number.isSafeInteger(remaining) ||
							remaining <= 0 ||
							remaining > 2147483647
						)
							throw new FatalError("invalid agent deadline");
						const timer = setTimeout(() => controller.abort(), remaining);
						try {
							signal.throwIfAborted();
							const evidence = parseAgentEvidence(
								await interruptible(signal, () =>
									ports.authorize(task, signal),
								),
							);
							signal.throwIfAborted();
							const now = ports.nowMs();
							if (
								!Number.isSafeInteger(now) ||
								evidence.tenant !== task.tenant ||
								evidence.target !== task.target ||
								evidence.revision !== task.revision ||
								evidence.capturedAt > now ||
								now >= task.deadline
							)
								throw new FatalError("invalid evidence");
							const proposal = await interruptible(signal, () =>
								ports.reason(task, evidence, signal),
							);
							signal.throwIfAborted();
							return boundProposal(
								role,
								task,
								evidence,
								proposal,
								ports.nowMs(),
							);
						} catch {
							throw new FatalError("agent reasoning failed");
						} finally {
							clearTimeout(timer);
						}
					},
					{ retries: 0, idempotencyKey: id },
				);
			},
		});
		const result = ports.engine
			.journal(id)
			.then((history) =>
				history.length === 0
					? ports.engine.start(workflow, { ...task }, { runId: id })
					: ports.engine.resume(workflow, id, { ...task }),
			)
			.finally(() => active.delete(id));
		active.set(id, { controller, result });
		return result;
	}
	return {
		submit: run,
		resume: run,
		inspect: (task: AgentTask) =>
			ports.engine.journal(workflowRunId(agentTaskDigest(task))),
		cancel(task: AgentTask) {
			const current = active.get(agentTaskDigest(task));
			if (!current || current.controller.signal.aborted) return false;
			current.controller.abort();
			return true;
		},
	};
}

export interface AgentApproval {
	role: AgentDefinition;
	task: AgentTask;
	proposal: AgentProposal;
	evidence: AgentEvidence;
	decision: AgentDecision;
}

export function checkAgentApproval(input: AgentApproval, now: number) {
	const role = parseAgentDefinition(input.role);
	const task = parseAgentTask(input.task);
	const proposal = boundProposal(
		role,
		task,
		parseAgentEvidence(input.evidence),
		input.proposal,
		now,
	);
	const decision = parseAgentDecision(input.decision);
	const key = agentProposalDigest(proposal);
	if (
		role.profile !== "operation" ||
		task.principal === task.owner ||
		!permitsAgentAction(role.role, proposal.action) ||
		role.capabilities?.some(
			(action) => !permitsAgentAction(role.role, action),
		) ||
		decision.decision !== "approve" ||
		decision.principal === task.principal ||
		decision.principal === task.owner ||
		decision.proposalDigest !== key ||
		decision.policy !== task.policy ||
		decision.expiresAt <= now ||
		decision.expiresAt > proposal.expiresAt
	)
		throw new FatalError("agent approval denied");
	return key;
}
