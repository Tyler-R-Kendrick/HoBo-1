import { createHash } from "node:crypto";
import { create, toBinary } from "@bufbuild/protobuf";
import {
	AgentDecisionSchema,
	AgentOperationSchema,
} from "./_generated/agent_task_pb.js";
import {
	parseAgentDecision,
	parseAgentDefinition,
	parseAgentEvidence,
	parseAgentOperation,
	parseAgentProposal,
	parseAgentReceipt,
	parseAgentTask,
} from "./_generated/cue/data_models/parse.js";
import type {
	AgentOperation,
	AgentReceipt,
} from "./_generated/cue/data_models/types.js";
import {
	type AgentAuthorityPorts,
	checkAgentAuthority,
	checkAgentReceipt,
} from "./agent-authority.js";
import {
	type AgentApproval,
	agentProposalDigest,
	agentTaskDigest,
	checkAgentApproval,
} from "./agent-task.js";
import { FatalError } from "./errors.js";
import { nextEnvelope } from "./replay/recorder.js";
import type { EventStoreWriter } from "./replay/store.js";

export type OperationWatermark = Readonly<{
	stream: string;
	sequence: number;
	digest: string;
}>;

export interface AgentOperationPorts {
	watermark?: {
		matches(expected: OperationWatermark): Promise<boolean>;
		advance(
			expected: OperationWatermark,
			next: OperationWatermark,
		): Promise<boolean>;
	};
	authority?: AgentAuthorityPorts;
	store: EventStoreWriter;
	nowMs(): number;
	leaseMs: number;
	authorize(
		input: Readonly<AgentApproval>,
		mode: "dispatch" | "reconcile",
	): boolean;
	dispatch(
		input: Readonly<AgentApproval>,
		lease: Readonly<AgentOperation>,
	): Promise<AgentReceipt>;
	lookup(
		input: Readonly<AgentApproval>,
		lease: Readonly<AgentOperation>,
	): Promise<AgentReceipt | undefined>;
}

function fingerprint(parts: string[]) {
	return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

export function initialOperationWatermark(
	tenant: string,
	target: string,
): OperationWatermark {
	const stream = `agent/resource/${fingerprint([tenant, target])}`;
	return Object.freeze({
		stream,
		sequence: 0,
		digest: fingerprint(["agent.operation.v1", stream]),
	});
}

function extend(
	previous: OperationWatermark,
	operation: AgentOperation,
): OperationWatermark {
	const sequence = previous.sequence + 1;
	const digest = createHash("sha256")
		.update(previous.digest)
		.update(String(sequence))
		.update(
			toBinary(AgentOperationSchema, create(AgentOperationSchema, operation)),
		)
		.digest("hex");
	return Object.freeze({ stream: previous.stream, sequence, digest });
}

function lockedApproval(value: AgentApproval) {
	return Object.freeze({
		task: parseAgentTask(value.task),
		role: parseAgentDefinition(value.role),
		evidence: parseAgentEvidence(value.evidence),
		proposal: parseAgentProposal(value.proposal),
		decision: parseAgentDecision(value.decision),
	});
}

function matchingLease(old: AgentOperation, next: AgentOperation) {
	return (
		old.operationDigest === next.operationDigest &&
		old.taskDigest === next.taskDigest &&
		old.proposalDigest === next.proposalDigest &&
		old.evidenceDigest === next.evidenceDigest &&
		old.decisionDigest === next.decisionDigest &&
		old.policy === next.policy
	);
}

async function history(
	store: EventStoreWriter,
	initial: OperationWatermark,
	watermark: AgentOperationPorts["watermark"],
) {
	const { stream } = initial;
	let cursor = initial;
	const events = await store.readStream(stream);
	let head: AgentOperation | undefined;
	const confirmed = new Map<string, AgentOperation>();
	for (const [i, event] of events.entries()) {
		const op = parseAgentOperation(event.data);
		if (
			event.seq !== i + 1 ||
			event.streamId !== stream ||
			event.type !== "agent.operation.v1" ||
			(op.state === "confirmed") !== (op.receiptDigest !== undefined) ||
			confirmed.has(op.operationDigest)
		)
			throw new FatalError("invalid operation history");
		if (op.state === "reserved") {
			if (op.epoch !== i + 1 || (head && head.state !== "confirmed"))
				throw new FatalError("overlapping operation");
		} else {
			if (!head || head.state === "confirmed" || !matchingLease(head, op))
				throw new FatalError("missing operation lease");
			if (op.state === "confirmed") {
				if (op.epoch !== head.epoch || op.leaseUntil !== head.leaseUntil)
					throw new FatalError("invalid operation receipt");
				confirmed.set(op.operationDigest, op);
			} else if (op.epoch !== i + 1 || op.leaseUntil <= head.leaseUntil)
				throw new FatalError("invalid takeover");
		}
		if (watermark !== undefined) cursor = extend(cursor, op);
		head = op;
	}
	if (watermark !== undefined && (await watermark.matches(cursor)) !== true)
		throw new FatalError("operation watermark mismatch");
	return { head, confirmed, seq: events.length, cursor };
}

export async function executeAgentOperation(
	ports: AgentOperationPorts,
	value: AgentApproval,
	mode: "dispatch" | "reconcile",
): Promise<AgentOperation> {
	if (mode !== "dispatch" && mode !== "reconcile")
		throw new FatalError("invalid operation mode");
	const input = lockedApproval(value);
	const authority = ports.authority;
	const { task, proposal, decision } = input;
	const { store, watermark } = ports;
	const initial = initialOperationWatermark(task.tenant, task.target);
	const operationDigest = fingerprint([
		task.tenant,
		task.target,
		task.revision,
		proposal.action,
		proposal.intentDigest,
	]);
	const proposalDigest = agentProposalDigest(proposal);
	if (ports.authorize(input, mode) !== true)
		throw new FatalError("operation denied");
	const { head, confirmed, seq, cursor } = await history(
		store,
		initial,
		watermark,
	);
	const previous = confirmed.get(operationDigest);

	const now = ports.nowMs();
	if (
		!Number.isSafeInteger(now) ||
		now < 1 ||
		!Number.isSafeInteger(ports.leaseMs) ||
		ports.leaseMs <= 0
	)
		throw new FatalError("invalid operation clock");
	const lease = parseAgentOperation({
		operationDigest,
		proposalDigest,
		taskDigest: agentTaskDigest(task),
		policy: task.policy,
		evidenceDigest: proposal.evidenceDigest,
		decisionDigest: createHash("sha256")
			.update(
				toBinary(AgentDecisionSchema, create(AgentDecisionSchema, decision)),
			)
			.digest("hex"),
		state: mode === "dispatch" ? "reserved" : "reconciling",
		epoch: seq + 1,
		leaseUntil: now + ports.leaseMs,
	});
	if (previous) {
		if (!matchingLease(previous, lease))
			throw new FatalError("operation belongs to a different approval");
		if (ports.authorize(input, mode) !== true)
			throw new FatalError("operation denied");
		return previous;
	}
	let grant: string | undefined;
	if (mode === "dispatch") {
		checkAgentApproval(input, now);
		grant = checkAgentAuthority(authority, input, now);
		if (head && head.state !== "confirmed")
			throw new FatalError("operation needs reconciliation");
	} else if (
		!head ||
		head.state === "confirmed" ||
		head.leaseUntil > now ||
		!matchingLease(head, lease)
	)
		throw new FatalError("reconciliation denied");
	let mark = cursor;
	const append = async (op: AgentOperation, expected: number) => {
		await store.append(
			nextEnvelope(
				initial.stream,
				expected + 1,
				"agent.operation.v1",
				Object.freeze({ ...op }),
			),
			expected,
		);
		if (watermark !== undefined) {
			const next = extend(mark, op);
			if ((await watermark.advance(mark, next)) !== true)
				throw new FatalError("operation watermark conflict");
			mark = next;
		}
	};
	await append(lease, seq);
	const start = ports.nowMs();
	if (
		!Number.isSafeInteger(start) ||
		start < now ||
		start >= lease.leaseUntil ||
		ports.authorize(input, mode) !== true
	)
		throw new FatalError("operation fenced");
	Object.freeze(lease);
	if (mode === "dispatch") {
		checkAgentApproval(input, start);
		checkAgentAuthority(authority, input, start, lease, grant);
	}
	const response =
		mode === "dispatch"
			? await ports.dispatch(input, lease)
			: await ports.lookup(input, lease);
	if (!response) throw new FatalError("operation outcome unknown");
	const receipt = parseAgentReceipt(response);
	const end = ports.nowMs();
	if (
		!Number.isSafeInteger(end) ||
		end < start ||
		end >= lease.leaseUntil ||
		receipt.recordedAt > end ||
		(mode === "dispatch" && receipt.recordedAt < start) ||
		receipt.operationDigest !== operationDigest ||
		receipt.proposalDigest !== proposalDigest
	)
		throw new FatalError("operation receipt fenced");
	if (proposal.action !== "report") {
		await checkAgentReceipt(authority, input, Object.freeze(receipt));
		const verifiedAt = ports.nowMs();
		if (
			!Number.isSafeInteger(verifiedAt) ||
			verifiedAt < end ||
			verifiedAt >= lease.leaseUntil
		)
			throw new FatalError("operation verification fenced");
	}
	const result = parseAgentOperation({
		...lease,
		state: "confirmed",
		receiptDigest: receipt.receiptDigest,
	});
	await append(result, seq + 1);
	return result;
}
