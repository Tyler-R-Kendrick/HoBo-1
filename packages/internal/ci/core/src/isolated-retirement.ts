import { clone, toJsonString } from "@bufbuild/protobuf";
import { type Lease, LeaseSchema } from "./_generated/ci_pb.js";
import type { CiProviderRegistry } from "./provider-contract.js";
import { ciUsageAtOrBefore } from "./usage-time.js";

export function isIsolatedRetirementTransition(
	providers: CiProviderRegistry,
	before: Lease,
	after: Lease,
	type: string,
	at: string,
): boolean {
	if (
		before.pipelineId ||
		!providers.get(before.provider)?.retireIsolated ||
		!["dispatching", "dispatched", "claiming", "running", "uncertain"].includes(
			before.state,
		) ||
		before.sandboxName !== `hobo-${before.id}` ||
		!before.sandboxSessionId ||
		!ciUsageAtOrBefore(before.createdAt, at)
	)
		return false;
	const stageChange =
		type === "ci.SandboxStopRequested" &&
		["created", "registering", "starting", "running"].includes(
			before.sandboxStage,
		) &&
		after.sandboxStage === "stopping" &&
		!before.usageCompletedAt &&
		!after.usageCompletedAt;
	const stopped =
		type === "ci.SandboxStopped" &&
		before.sandboxStage === "stopping" &&
		after.sandboxStage === "stopped" &&
		!before.usageCompletedAt &&
		!after.usageCompletedAt;
	const removed =
		type === "ci.SandboxRemoved" &&
		before.sandboxStage === "stopped" &&
		after.sandboxStage === "stopped" &&
		!before.usageCompletedAt &&
		after.usageCompletedAt === at;
	if (!stageChange && !stopped && !removed) return false;
	const normalized = clone(LeaseSchema, after);
	normalized.sandboxStage = before.sandboxStage;
	normalized.usageCompletedAt = before.usageCompletedAt;
	return (
		toJsonString(LeaseSchema, normalized) === toJsonString(LeaseSchema, before)
	);
}

export function validateIsolatedRetirementTransition(
	providers: CiProviderRegistry,
	before: Lease,
	after: Lease,
	type: string,
	at: string,
): boolean {
	if (
		!providers.get(before.provider)?.retireIsolated ||
		![
			"ci.SandboxStopRequested",
			"ci.SandboxStopped",
			"ci.SandboxRemoved",
		].includes(type)
	)
		return false;
	if (!isIsolatedRetirementTransition(providers, before, after, type, at)) {
		throw new Error("invalid isolated retirement transition");
	}
	return true;
}
