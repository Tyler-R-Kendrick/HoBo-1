import { checkAgentDecision } from "./_generated/cue/data_models/parse.js";
import type {
	AgentOperation,
	AgentReceipt,
} from "./_generated/cue/data_models/types.js";
import type { AgentApproval } from "./agent-task.js";
import { FatalError } from "./errors.js";

export interface AgentScopeGrant {
	readonly id: string;
	readonly taskDigest: string;
	readonly environmentDigest: string;
	readonly action: string;
	readonly ceiling: "observe" | "suggest" | "apply";
	readonly opensAtMs: number;
	readonly closesAtMs: number;
	readonly expiresAtMs: number;
	readonly cap: number;
	readonly cooldownMs: number;
}

export interface AgentAuthoritySnapshot {
	readonly grant: AgentScopeGrant;
	readonly policy: string;
	readonly head: string;
	readonly confident: boolean;
	readonly invalidatedAtMs: number;
	readonly used: number;
	readonly lastClaimAtMs: number | null;
}

export function withdrawAgentAuthority(
	snapshot: AgentAuthoritySnapshot,
	atMs: number,
): AgentAuthoritySnapshot {
	if (
		!Number.isSafeInteger(atMs) ||
		atMs < 1 ||
		!Number.isSafeInteger(snapshot.invalidatedAtMs) ||
		atMs < snapshot.invalidatedAtMs
	)
		throw new FatalError("invalid authority clock");
	return Object.freeze({
		...snapshot,
		confident: false,
		head: "",
		invalidatedAtMs: atMs,
	});
}

export interface AgentActionProof {
	readonly principal: string;
	readonly reviewer: string;
	readonly reviewerKind: "user";
	readonly proposalDigest: string;
	readonly testedReversal: string;
	readonly verifiedAtMs: number;
	readonly expiresAtMs: number;
}

interface ReceiptProof {
	principal: string;
	receiptDigest: string;
	proposalDigest: string;
	operationDigest: string;
}

export interface AgentAuthorityPorts {
	current(input: Readonly<AgentApproval>): AgentAuthoritySnapshot | undefined;
	verify(input: Readonly<AgentApproval>): AgentActionProof | undefined;
	consume(
		snapshot: Readonly<AgentAuthoritySnapshot>,
		lease: Readonly<AgentOperation>,
		now: number,
	): boolean;
	verifyReceipt(
		input: Readonly<AgentApproval>,
		receipt: Readonly<AgentReceipt>,
	): ReceiptProof | undefined | Promise<ReceiptProof | undefined>;
}

export function permitsAgentAction(role: string, action: string) {
	switch (role) {
		case "ci-publisher":
			return action === "publish-review" || action === "publish-issue";
		case "ci-queue":
			return action === "queue";
		case "sre":
			return action === "reverse";
		case "ci.review":
		case "cd.rollout":
		case "sre.response":
			return action === "report";
		default:
			return false;
	}
}

function independent(input: Readonly<AgentApproval>, principal: string) {
	return (
		checkAgentDecision({ ...input.decision, principal }).ok &&
		principal !== input.task.owner &&
		principal !== input.task.principal &&
		principal !== input.decision.principal
	);
}

export function checkAgentAuthority(
	ports: AgentAuthorityPorts | undefined,
	input: Readonly<AgentApproval>,
	now: number,
	lease?: Readonly<AgentOperation>,
	expected?: string,
) {
	if (input.proposal.action === "report") return;
	const snapshot = ports?.current(input);
	if (!ports || !snapshot) throw new FatalError("agent grant required");
	const { task, proposal, evidence, decision } = input;
	const { grant, used, lastClaimAtMs, invalidatedAtMs } = snapshot;
	if (
		!grant?.id ||
		grant.ceiling !== "apply" ||
		(lease && grant.id !== expected) ||
		grant.action !== proposal.action ||
		grant.taskDigest !== proposal.taskDigest ||
		grant.environmentDigest !== task.context ||
		snapshot.policy !== task.policy ||
		snapshot.head !== decision.proposalDigest ||
		snapshot.confident !== true ||
		!Number.isSafeInteger(invalidatedAtMs) ||
		invalidatedAtMs < 0 ||
		evidence.capturedAt <= invalidatedAtMs ||
		!Number.isSafeInteger(grant.opensAtMs) ||
		grant.opensAtMs < 1 ||
		now < grant.opensAtMs ||
		!Number.isSafeInteger(grant.closesAtMs) ||
		now >= grant.closesAtMs ||
		!Number.isSafeInteger(grant.expiresAtMs) ||
		now >= grant.expiresAtMs ||
		!Number.isSafeInteger(grant.cap) ||
		!Number.isSafeInteger(used) ||
		used < 0 ||
		used >= grant.cap ||
		!Number.isSafeInteger(grant.cooldownMs) ||
		grant.cooldownMs <= 0 ||
		(used > 0 && lastClaimAtMs === null) ||
		(lastClaimAtMs !== null &&
			(!Number.isSafeInteger(lastClaimAtMs) ||
				lastClaimAtMs < 1 ||
				now - lastClaimAtMs < grant.cooldownMs))
	)
		throw new FatalError("agent grant denied");
	const proof = ports.verify(input);
	if (
		!proof ||
		!independent(input, proof.principal) ||
		proof.reviewerKind !== "user" ||
		proof.reviewer !== decision.principal ||
		proof.proposalDigest !== decision.proposalDigest ||
		proof.testedReversal !== proposal.reversal ||
		!Number.isSafeInteger(proof.verifiedAtMs) ||
		proof.verifiedAtMs < evidence.capturedAt ||
		proof.verifiedAtMs > now ||
		!Number.isSafeInteger(proof.expiresAtMs) ||
		proof.expiresAtMs <= now
	)
		throw new FatalError("agent verification denied");
	if (lease && ports.consume(snapshot, lease, now) !== true)
		throw new FatalError("agent grant fenced");
	return grant.id;
}

export async function checkAgentReceipt(
	ports: AgentAuthorityPorts | undefined,
	input: Readonly<AgentApproval>,
	receipt: Readonly<AgentReceipt>,
) {
	if (input.proposal.action === "report") return;
	const proof = await ports?.verifyReceipt(input, receipt);
	if (
		!proof ||
		!independent(input, proof.principal) ||
		proof.receiptDigest !== receipt.receiptDigest ||
		proof.proposalDigest !== receipt.proposalDigest ||
		proof.operationDigest !== receipt.operationDigest
	)
		throw new FatalError("agent receipt unverified");
}
