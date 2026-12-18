import { sha256Digest } from "../../artifacts/digest.js";
import { canonicalJson } from "../../freight/canonical.js";
import { stringAt } from "../../freight/json.js";
import { releaseId } from "../../freight/release.js";
import type { CdContext, Digest } from "../../ports.js";
import { planIdentity, releaseTargetId } from "../../promotion/release-plan.js";
import {
	createReleaseOperations,
	releaseOperationId,
} from "../../reconcile/release-operations.js";
import { readReleaseRollout } from "../../rollout/release-controller.js";
import type {
	DeliveryDestination,
	DeliveryHost,
	DeliveryInput,
	ReviewedDeliveryPorts,
} from "./contracts.js";
import {
	digest,
	precedingAssignments,
	reviewed,
	unavailable,
} from "./journal.js";

export function hostedWeb(input: DeliveryInput, provider: DeliveryDestination) {
	return (
		!!provider.hosted &&
		input.target.environment === "production" &&
		((provider.type === "static" &&
			provider.subject === "content" &&
			(provider.operation === "publish" || provider.operation === "restore")) ||
			(provider.type === "staged" &&
				provider.subject === "revision" &&
				(provider.operation === "promote" || provider.operation === "restore")))
	);
}

export async function hostedRecovery(
	host: DeliveryHost,
	input: DeliveryInput,
	provider: DeliveryDestination,
	read: ReviewedDeliveryPorts["hostedReceipt"],
	ctx: CdContext,
) {
	const { gate, predecessorId, revision, target, memberKey, tenant } = input;
	const link = provider.hostedRestore;
	if (
		!read ||
		!link ||
		!hostedWeb(input, provider) ||
		input.required === false ||
		input.canaryPercent !== undefined ||
		predecessorId === "none" ||
		predecessorId === revision ||
		input.stateVersion !== predecessorId ||
		(gate &&
			(gate.expectedRevision !== predecessorId ||
				gate.observedRevision !== predecessorId))
	)
		return unavailable();
	const operations = createReleaseOperations(host.store, {
		tenant,
		authorize: async () => false,
		holds: async () => false,
	});
	const evidence: Digest[] = [];
	const lane = await precedingAssignments(host, input);
	for (const [i, { step, plan }] of lane.entries()) {
		const prior = i === 0;
		const expected = prior ? revision : predecessorId;
		const stepId = stringAt(step, "stepId") ?? unavailable();
		const targetId = digest(stringAt(step, "targetId") ?? "");
		const action =
			step.operation === "restore"
				? "restore"
				: provider.type === "static"
					? "publish"
					: "promote";
		if (
			targetId !== releaseTargetId(target) ||
			step.operation !== action ||
			step.recovery !== "restore" ||
			step.memberKey !== memberKey ||
			(prior
				? plan.releaseId !== input.releaseId ||
					step.configDigest !== provider.configDigest
				: step.predecessorId !== revision) ||
			(await reviewed(host, plan)).decision !== "approved"
		)
			return unavailable();
		const operationId = releaseOperationId({ plan, targetId, stepId, action });
		if (
			operationId !== (prior ? link.priorOperationId : link.currentOperationId)
		)
			return unavailable();
		const state = await operations.read(operationId, ctx);
		const receipt = await read(operationId, ctx);
		const record = await host.cd.releases.get(plan.releaseId, ctx);
		const member = record?.release?.members.find((m) => m.key === memberKey);
		if (
			!record?.release ||
			releaseId(record.release) !== plan.releaseId ||
			!member ||
			member.type !== provider.type ||
			member.subject.case !== provider.subject ||
			(member.subject.case === "revision" &&
				(member.subject.value.provider !== target.provider ||
					member.subject.value.account !== target.account ||
					member.subject.value.project !== target.project ||
					member.subject.value.id !== expected))
		)
			return unavailable();
		const plannedId =
			member.subject.case === "revision"
				? member.subject.value.id
				: member.subject.value;
		if (
			!receipt ||
			receipt.operationId !== operationId ||
			receipt.targetId !== targetId ||
			receipt.provider !== target.provider ||
			receipt.memberKey !== memberKey ||
			receipt.plannedId !== plannedId ||
			receipt.observedVersion !== expected ||
			receipt.remoteReceipt !== expected ||
			receipt.requestDigest !== step.configDigest ||
			!state.ok ||
			state.value.status !== "accepted" ||
			state.value.requestDigest !== step.configDigest ||
			!state.value.evidenceDigest ||
			state.value.evidenceDigest !==
				sha256Digest(new TextEncoder().encode(canonicalJson({ ...receipt })))
		)
			return unavailable();
		const sample = (await readReleaseRollout(host.store, plan)).progress.get(
			stepId,
		);
		if (
			!sample ||
			sample.originDrift ||
			sample.startedAt <= 0 ||
			sample.startedAt > ctx.now() ||
			(sample.status !== "READY" &&
				(prior || sample.status !== "HEALTH_BREACH"))
		)
			return unavailable();
		evidence.push(
			operationId,
			state.value.evidenceDigest,
			planIdentity([operationId, sample]),
		);
	}
	return evidence;
}
