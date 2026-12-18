import {
	type ReleaseCommand,
	type ReleaseOperatorOptions,
	releaseOperator,
} from "@hobo-labs/platform-sdk/operators";

type Proposal = Extract<ReleaseCommand, { verb: "propose" }>;
type Assert<T extends true> = T;
type Changed = Omit<Proposal, "params"> & { params: { candidateId: string } };
export type InvalidProposalRejected = Assert<
	Changed extends ReleaseCommand ? false : true
>;
export type TransportRequired = Assert<
	Omit<ReleaseOperatorOptions, "transport"> extends ReleaseOperatorOptions
		? false
		: true
>;

export async function usePublishedRelease(
	options: ReleaseOperatorOptions,
	targetId: string,
) {
	const operator = releaseOperator(options);
	const listed = await operator.list({ limit: 1 });
	if (!listed.ok) return listed.reason;
	const item = listed.value.items[0];
	if (!item) return "EMPTY";
	const request: Proposal = {
		v: 1,
		verb: "propose",
		app: options.app,
		subjectId: item.releaseId,
		expectedVersion: 1,
		idempotencyKey: "release-01",
		reason: "Review the signed desktop feed",
		params: { targetId },
	};
	const response = await operator.action(request);
	if (!response.ok) {
		if ("decision" in response && response.decision === "denied")
			return { denied: response.reason, review: response.response.remediation };
		return response.reason;
	}
	if (response.decision !== "accepted") return response.decision;
	const status = await operator.operation(response.response.operationId);
	return status.ok ? status.value.state : status.reason;
}

import {
	createReviewedDelivery,
	type DeliveryActions,
	type DeliveryHost,
	type ReviewedDeliveryPorts,
} from "@hobo-labs/platform-sdk/operators";

export function bindDelivery(
	ports: ReviewedDeliveryPorts,
	host: DeliveryHost,
): DeliveryActions {
	return createReviewedDelivery(ports).bind(host);
}
