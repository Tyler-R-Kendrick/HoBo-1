import { isJsonString, type JsonValue } from "@hobo/core/json";
import {
	type BoundaryContract,
	type CompatibilityReason,
	checkCompatibility,
	parseBoundaryContract,
} from "./contract-ir.js";

// public-contract: can-deploy compatibility gate schema version.
export const CAN_DEPLOY_SCHEMA_VERSION = "hobo.can-deploy/v1";
// public-contract: compat gate passed fact name.
export const COMPAT_GATE_PASSED = "compat.GatePassed";
// public-contract: compat gate failed fact name.
export const COMPAT_GATE_FAILED = "compat.GateFailed";

export interface ResourcePlanRef {
	name: string;
	port: string;
	provider?: string;
}

export interface DeploymentPlanInput {
	objective?: string;
	resources: ResourcePlanRef[];
}

// domain-view: parsed deployed-state snapshot; wire form is CanDeployResult inputs in data-models/contracts.proto.
export interface DeployedContractState {
	contracts: BoundaryContract[];
}

export interface CandidateDeployment {
	plan: DeploymentPlanInput;
	contracts: BoundaryContract[];
}

export interface CompatibilityMatrixRow {
	channel: string;
	contractId: string;
	deployedVersion: string | null;
	candidateVersion: string;
	compatible: boolean;
}

// domain-view: parsed can-deploy verdict; wire form is CanDeployResult in data-models/contracts.proto.
export interface CanDeployResult {
	schemaVersion: typeof CAN_DEPLOY_SCHEMA_VERSION;
	ok: boolean;
	target: string;
	matrix: CompatibilityMatrixRow[];
	reasons: CompatibilityReason[];
	summary: string;
	suggestedFixes: string[];
	events: CompatGateEvent[];
}

export interface CompatGateEvent {
	type: string;
	schemaVersion: string;
	target: string;
	matrix: CompatibilityMatrixRow[];
	reasons: CompatibilityReason[];
	summary: string;
	suggestedFixes: string[];
}

export interface CanDeployInput {
	target: string;
	deployedState: DeployedContractState;
	candidate: CandidateDeployment;
}

export function evaluateCanDeploy(input: CanDeployInput): CanDeployResult {
	const target = requireString(input.target, "target");
	const deployed = new Map<string, BoundaryContract>();
	for (const contract of input.deployedState?.contracts ?? []) {
		const parsed = parseBoundaryContract(contract);
		deployed.set(parsed.edge.channel, parsed);
	}

	const matrix: CompatibilityMatrixRow[] = [];
	const reasons: CompatibilityReason[] = [];

	for (const candidateRaw of input.candidate?.contracts ?? []) {
		const candidate = parseBoundaryContract(candidateRaw);
		const prior = deployed.get(candidate.edge.channel);
		if (!prior) {
			matrix.push({
				channel: candidate.edge.channel,
				contractId: candidate.id,
				deployedVersion: null,
				candidateVersion: candidate.version,
				compatible: true,
			});
			continue;
		}

		const result = checkCompatibility(prior, candidate);
		matrix.push({
			channel: candidate.edge.channel,
			contractId: candidate.id,
			deployedVersion: prior.version,
			candidateVersion: candidate.version,
			compatible: result.kind === "compatible",
		});
		if (result.kind === "breaking") {
			reasons.push(...result.reasons);
		}
	}

	const ok = reasons.length === 0;
	const firstReason = reasons[0];
	const summary =
		ok || firstReason === undefined
			? "compatible"
			: buildSummary(target, firstReason);
	const suggestedFixes =
		ok || firstReason === undefined ? [] : buildSuggestedFixes(firstReason);

	const event = {
		type: ok ? COMPAT_GATE_PASSED : COMPAT_GATE_FAILED,
		schemaVersion: CAN_DEPLOY_SCHEMA_VERSION,
		target,
		matrix,
		reasons,
		summary,
		suggestedFixes,
	};

	return {
		schemaVersion: CAN_DEPLOY_SCHEMA_VERSION,
		ok,
		target,
		matrix,
		reasons,
		summary,
		suggestedFixes,
		events: [event],
	};
}

export function replayCanDeployDecision(
	events: CompatGateEvent[] = [],
): CanDeployResult {
	const event = events.at(-1);
	if (
		!event ||
		(event.type !== COMPAT_GATE_PASSED && event.type !== COMPAT_GATE_FAILED)
	) {
		throw new Error("no compat.Gate event to replay");
	}
	return {
		schemaVersion: CAN_DEPLOY_SCHEMA_VERSION,
		ok: event.type === COMPAT_GATE_PASSED,
		target: event.target,
		matrix: event.matrix,
		reasons: event.reasons,
		summary: event.summary,
		suggestedFixes: event.suggestedFixes,
		events,
	};
}

function buildSummary(target: string, reason: CompatibilityReason): string {
	if (reason.code === "required-field-removed") {
		return `blocked: ${reason.contractId}@${reason.nextVersion} on ${reason.channel} removed ${reason.fields.join(", ")}, but consumers running in ${target} require them.`;
	}
	return `blocked: ${reason.contractId} ${reason.code} on ${reason.channel} (${target}): ${reason.message}`;
}

function buildSuggestedFixes(reason: CompatibilityReason): string[] {
	if (reason.code === "required-field-removed") {
		return [
			`dual-publish ${reason.fields.join(", ")} during a migration window`,
			`deploy the consumer that tolerates missing ${reason.fields.join(", ")} first`,
			"add a compatibility shim",
		];
	}
	if (reason.code === "version-regressed") {
		return [`promote a version >= ${reason.prevVersion}`];
	}
	return ["reconcile the contract change with running consumers"];
}

function requireString(value: JsonValue, field: string): string {
	if (!isJsonString(value) || value.trim() === "") {
		throw new Error(`${field} is required`);
	}
	return value;
}
