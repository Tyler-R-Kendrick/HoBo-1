import {
	type ReleaseCommand,
	type ReleaseOperatorOptions,
	releaseOperator,
} from "../src/index.js";

type Assert<T extends true> = T;
type Proposal = Extract<ReleaseCommand, { verb: "propose" }>;
type InvalidParams = Omit<Proposal, "params"> & {
	params: { candidateId: string };
};
type InvalidVersion = Omit<Proposal, "v"> & { v: 2 };
type ActorOverride = Omit<Proposal, "actor"> & { actor: string };
export type InvalidPairsRejected = Assert<
	InvalidParams extends ReleaseCommand ? false : true
>;
export type VersionChecked = Assert<
	InvalidVersion extends ReleaseCommand ? false : true
>;
export type ActorBound = Assert<
	ActorOverride extends ReleaseCommand ? false : true
>;
export type WeakTrustRejected = Assert<
	"unverified" extends ReleaseOperatorOptions["minimumAssurance"] ? false : true
>;

export async function operatorSession(
	options: ReleaseOperatorOptions,
	targetId: string,
) {
	const client = releaseOperator(options);
	const list = await client.list();
	if (!list.ok || !list.value.items[0]) return;
	const release = await client.release(list.value.items[0].releaseId);
	if (!release.ok) return;
	const decision = await client.action({
		v: 1,
		verb: "propose",
		app: options.app,
		subjectId: release.value.releaseId,
		expectedVersion: 3,
		reason: "Review release 1",
		idempotencyKey: "proposal-a",
		params: { targetId },
	});
	if (decision.ok && decision.decision === "accepted")
		return client.operation(decision.response.operationId);
	if (!decision.ok && decision.reason === "CONFLICT" && "request" in decision)
		return decision.request.subjectId;
}
